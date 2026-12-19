'use strict';

// =====================================================================
// ジグソーパズル
//   - 画像（ファイル / URL / ドラッグ＆ドロップ）からパズルを生成
//   - 画像の縦横比に合わせて分割数を自動計算
//   - 近くの正しいピースへ自動スナップし、グループとして移動
//   - ヒント（完成図の重ね表示）、回転モード、効果音、背景色、全画面
//   - マウス / タッチ / Apple Pencil を Pointer Events で統一処理
// =====================================================================

const TAB_RATIO = 0.22;        // ピース短辺に対する凸部の大きさ
const SNAP_RATIO = 0.22;       // ピース短辺に対するスナップ距離
const PUZZLE_FILL = 0.8;       // 完成サイズが盤面に占める割合
const TAP_MAX_MOVE = 6;        // タップ判定の最大移動量(px)
const TAP_MAX_MS = 300;        // タップ判定の最大時間(ms)
const GHOST_OPACITY = 0.5;     // ヒント（完成図）の濃さ
const TAB_REACH = 1.25;        // 凸部の最大張り出し（tabSize 比、実形状は約1.19）
const EDGE_BLEED = 0.75;       // ピース縁の塗り足し幅(px)
const MAX_DPR = 2;
const UI_FONT = "-apple-system, BlinkMacSystemFont, 'Hiragino Sans', 'Helvetica Neue', 'Noto Sans JP', sans-serif";             // 描画解像度の上限（iPad の負荷対策）
const STORAGE_KEY = 'jigsaw-settings';

// ===== DOM =====
const $ = (id) => document.getElementById(id);
const canvas = $('gameCanvas');
const ctx = canvas.getContext('2d');
const board = $('board');
const ui = {
    pasteBtn: $('pasteBtn'),
    difficulty: $('difficulty'),
    startBtn: $('startBtn'),
    shuffleBtn: $('shuffleBtn'),
    ghostToggle: $('ghostToggle'),
    rotationToggle: $('rotationToggle'),
    soundToggle: $('soundToggle'),
    bgColor: $('bgColor'),
    fullscreenBtn: $('fullscreenBtn'),
    timer: $('timer'),
    progress: $('progress'),
    progressBar: $('progressBar'),
    status: $('status'),
    toolbar: $('toolbar'),
    toggleToolbar: $('toggleToolbar'),
    completeBar: $('completeBar'),
    clearTime: $('clearTime'),
    clearPieces: $('clearPieces'),
    playAgainBtn: $('playAgainBtn'),
};

// ===== State =====
let viewW = 0, viewH = 0, dpr = 1;
let image = null;          // 読み込んだ元画像
let imageSrc = '';         // 読み込み中の画像のURL
let gameImageSrc = '';     // プレイ中のパズルの画像URL（完成モーダル用）
let imageObjectUrl = null; // ローカルファイル・貼り付け画像の ObjectURL
let boardImage = null;     // 完成サイズに縮小した画像（ピース切り出し・ヒント用）

let cols = 0, rows = 0;
let pieceW = 0, pieceH = 0, tabSize = 0;
let puzzleW = 0, puzzleH = 0;

let pieces = [];           // { id, row, col, x, y, rotation, groupId, path, off }
let groups = new Map();    // groupId -> Set<pieceId>
let renderOrder = [];      // 描画順（後ろほど手前）
let nextGroupId = 0;

let gameActive = false;
let gameImage = null;      // プレイ中のパズルの元画像
let completeView = null;   // 完成表示のアニメーション状態 { start, from }
let dragging = null;       // { groupId, pointerId, lastX, lastY, startX, startY, startTime, moved }
let staticLayer = null;    // ドラッグ中に動かないピースを焼き込んだキャンバス
let renderRequested = false;

let timerStart = 0;
let timerElapsed = 0;
let timerInterval = null;

let audioCtx = null;

const settings = {
    difficulty: '48',
    ghost: false,
    rotation: false,
    sound: true,
    bgColor: '#2c2c2e',
};

// =====================================================================
// 初期化
// =====================================================================
function init() {
    loadSettings();
    applySettingsToUI();

    if (!(document.fullscreenEnabled || document.webkitFullscreenEnabled)) {
        ui.fullscreenBtn.style.display = 'none'; // iPhone Safari など
    }

    // 画像
    setupDragAndDrop();
    setupPaste();

    // ゲーム操作
    ui.difficulty.addEventListener('change', () => {
        settings.difficulty = ui.difficulty.value;
        saveSettings();
        updatePieceInfo();
    });
    ui.startBtn.addEventListener('click', () => {
        if (gameActive && groups.size < pieces.length) {
            showConfirm('進行中のパズルを破棄して新しく始めますか？', startGame);
            return;
        }
        startGame();
    });
    ui.shuffleBtn.addEventListener('click', shuffleGroups);

    // 表示設定
    ui.ghostToggle.addEventListener('change', () => {
        settings.ghost = ui.ghostToggle.checked; saveSettings(); render();
    });
    ui.rotationToggle.addEventListener('change', () => {
        settings.rotation = ui.rotationToggle.checked; saveSettings();
        // 回転をオフにしたら、回っているピースを元の向きに戻す
        if (!settings.rotation && gameActive) {
            resetRotations();
            render();
        }
    });
    ui.soundToggle.addEventListener('change', () => {
        settings.sound = ui.soundToggle.checked; saveSettings();
    });
    ui.bgColor.addEventListener('input', () => {
        settings.bgColor = ui.bgColor.value; saveSettings(); render();
    });
    ui.fullscreenBtn.addEventListener('click', toggleFullscreen);
    ui.toggleToolbar.addEventListener('click', () => {
        ui.toolbar.classList.toggle('collapsed');
        handleResize();
    });

    // モーダル
    ui.playAgainBtn.addEventListener('click', startGame);

    // ポインタ操作（マウス・タッチ・ペンを統一）
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('lostpointercapture', onPointerUp);
    // 指を離した通知がキャンバスに届かなかった場合（画面端のジェスチャーや埋め込み表示など）でも、
    // 掴んだままの状態が残って以後の操作を受け付けなくならないようにする
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('blur', cancelDrag);
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) cancelDrag();
    });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    // 古い iOS でのスクロール・バウンス対策
    canvas.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', () => setTimeout(handleResize, 150));
    if (window.ResizeObserver) new ResizeObserver(handleResize).observe(board);

    updateProgress();
    handleResize();
}

// ===== Settings =====
function loadSettings() {
    try {
        Object.assign(settings, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'));
        delete settings.ghostOpacity; // 旧バージョンの設定（現在は固定値）
    } catch (_) { /* 無視 */ }
}

function saveSettings() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (_) { /* 無視 */ }
}

function applySettingsToUI() {
    if ([...ui.difficulty.options].some((o) => o.value === String(settings.difficulty))) {
        ui.difficulty.value = String(settings.difficulty);
    }
    ui.ghostToggle.checked = !!settings.ghost;
    ui.rotationToggle.checked = !!settings.rotation;
    ui.soundToggle.checked = !!settings.sound;
    ui.bgColor.value = settings.bgColor;
}

// ===== Layout =====
function handleResize() {
    // iOS Safari のビューポート高さ対策
    document.documentElement.style.setProperty('--vh', `${window.innerHeight * 0.01}px`);

    const w = board.clientWidth;
    const h = board.clientHeight;
    const newDpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    if (w === viewW && h === viewH && newDpr === dpr) return;

    viewW = w;
    viewH = h;
    dpr = newDpr;
    canvas.width = Math.round(viewW * dpr);
    canvas.height = Math.round(viewH * dpr);

    if (gameActive) {
        for (const gid of groups.keys()) clampGroupIntoView(gid);
        if (dragging) buildStaticLayer(groups.get(dragging.groupId));
    }
    render();
}

function puzzleOrigin() {
    return { x: (viewW - puzzleW) / 2, y: (viewH - puzzleH) / 2 };
}

// =====================================================================
// 画像の読み込み
// =====================================================================
function loadImageFile(file, message) {
    if (!file.type.startsWith('image/')) {
        showToast('画像ではないため読み込めません。');
        return;
    }
    const url = URL.createObjectURL(file);
    loadImage(url, () => {
        if (message) showToast(message);
        const old = imageObjectUrl;
        imageObjectUrl = url;
        // プレイ中のパズルが使っている画像は完成画面で表示するため残す
        if (old && old !== gameImageSrc) URL.revokeObjectURL(old);
    }, () => URL.revokeObjectURL(url));
}

function loadImage(src, onSuccess, onFail) {
    const img = new Image();
    let blockedByPolicy = false;
    // 表示環境のセキュリティ設定（CSP）で外部画像が止められたかを検出
    const onViolation = (e) => {
        if (e.blockedURI && src.startsWith(e.blockedURI)) blockedByPolicy = true;
    };
    document.addEventListener('securitypolicyviolation', onViolation);
    const cleanup = () => document.removeEventListener('securitypolicyviolation', onViolation);

    img.onload = () => {
        cleanup();
        if (onSuccess) onSuccess();
        image = img;
        imageSrc = src;
        ui.startBtn.disabled = false;
        updatePieceInfo();
        if (!gameActive) render();
    };
    img.onerror = () => {
        // violation イベントは onerror の直後に届くことがあるため少し待つ
        setTimeout(() => {
            cleanup();
            if (onFail) onFail();
            if (blockedByPolicy) {
                showToast('コピーされていたのは画像のURLで、この表示環境ではURLから画像を読み込めません。' +
                    '画像を写真アプリに保存してから、写真アプリで「コピー」して貼り付けてください。', 9000);
            } else if (/^https?:/i.test(src)) {
                showToast('コピーされていた画像のURLから読み込めませんでした。' +
                    '画像を写真アプリに保存してから、写真アプリで「コピー」して貼り付けてください。', 8000);
            } else {
                showToast('画像の読み込みに失敗しました。');
            }
        }, 50);
    };
    img.src = src;
}

const PASTED = '貼り付けた画像を読み込みました';

// 貼り付け・ドロップされたデータから画像データを取り出す
function extractImageFile(dt) {
    if (!dt) return null;
    return [...(dt.files || [])].find((f) => f.type.startsWith('image/')) ||
        [...(dt.items || [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile() ||
        null;
}

// 画像データが無い場合の代わり: コピーされた内容（HTML の <img> / URL）から画像の URL を探す
function findImageUrl({ html = '', uriList = '', text = '' }) {
    if (html) {
        const img = new DOMParser().parseFromString(html, 'text/html').querySelector('img[src]');
        const src = img && img.getAttribute('src');
        if (src && /^(https?:|data:image\/)/i.test(src)) return src;
    }
    const uri = uriList.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    if (uri && /^(https?:|data:image\/)/i.test(uri)) return uri;
    const t = text.trim();
    if (/^(https?:\/\/\S+|data:image\/\S+)$/i.test(t)) return t;
    return null;
}

function noImageMessage(types) {
    const how = navigator.maxTouchPoints > 1
        ? '画像を長押しして「コピー」してから貼り付けてください。'
        : '画像を右クリック→「画像をコピー」してから貼り付けてください。';
    const detail = types && types.length ? `（クリップボードの内容: ${types.join(', ')}）` : '';
    return `画像が見つかりません。${how}${detail}`;
}

// クリップボードの画像を取り出す（「画像を貼り付け」ボタン / Ctrl+V / ⌘V / 予備の貼り付け枠）
function setupPaste() {
    const target = $('pasteTarget');

    document.addEventListener('paste', (e) => {
        const dt = e.clipboardData;
        const inSheet = target.contains(e.target);
        const file = extractImageFile(dt);
        const url = !file && dt && findImageUrl({
            html: dt.getData('text/html'),
            uriList: dt.getData('text/uri-list'),
            text: dt.getData('text/plain'),
        });
        if (file || url || !inSheet) e.preventDefault();

        if (file) {
            closePasteSheet();
            loadImageFile(file, PASTED);
        } else if (url) {
            closePasteSheet();
            loadImage(url, () => showToast(PASTED));
        } else if (inSheet) {
            // 画像データを渡してこないブラウザ向け: 枠に貼り付けられた <img> から読み込む
            setTimeout(() => {
                const img = target.querySelector('img[src]');
                const src = img && img.getAttribute('src');
                resetPasteTarget();
                if (src) {
                    closePasteSheet();
                    loadImage(src, () => showToast(PASTED));
                } else {
                    showToast(noImageMessage(dt ? [...dt.types] : []), 8000);
                }
            }, 60);
        } else {
            showToast(noImageMessage(dt ? [...dt.types] : []), 8000);
        }
    });

    // 枠には画像の貼り付け以外を入力させない
    target.addEventListener('beforeinput', (e) => {
        if (e.inputType !== 'insertFromPaste') e.preventDefault();
    });
    $('pasteCancel').addEventListener('click', closePasteSheet);
    $('pasteModal').addEventListener('click', (e) => {
        if (e.target.id === 'pasteModal') closePasteSheet();
    });

    ui.pasteBtn.addEventListener('click', pasteFromClipboard);
}

function resetPasteTarget() {
    $('pasteTarget').textContent = 'ここを長押し';
}

function openPasteSheet() {
    resetPasteTarget();
    $('pasteModal').classList.add('show');
    $('pasteTarget').focus({ preventScroll: true });
}

function closePasteSheet() {
    const modal = $('pasteModal');
    if (!modal.classList.contains('show')) return;
    modal.classList.remove('show');
    $('pasteTarget').blur();
}

async function pasteFromClipboard() {
    let items;
    try {
        if (!navigator.clipboard?.read) throw new Error('unsupported');
        items = await navigator.clipboard.read();
    } catch (_) {
        // 読み取りが許可されなかった場合など
        if (navigator.maxTouchPoints > 1) {
            openPasteSheet();
            return;
        }
        const mac = /Mac|iPhone|iPad/.test(navigator.platform);
        showToast(navigator.maxTouchPoints > 1
            ? 'クリップボードを読み取れませんでした。ボタンを押した後に表示される「ペースト」を押してください。'
            : `クリップボードを読み取れませんでした。${mac ? '⌘' : 'Ctrl'}+V で貼り付けてください。`, 7000);
        return;
    }

    const allTypes = [...new Set(items.flatMap((i) => [...i.types]))];

    // 1. 画像データ（形式が複数あれば、取り出せるものを順に試す）
    for (const item of items) {
        for (const type of item.types.filter((t) => t.startsWith('image/'))) {
            try {
                const blob = await item.getType(type);
                if (blob && blob.size > 0) {
                    loadImageFile(new File([blob], 'clipboard', { type: blob.type || type }), PASTED);
                    return;
                }
            } catch (_) { /* 次の形式を試す */ }
        }
    }

    // 2. 画像データが無い場合（WebP 画像などで URL だけがコピーされることがある）は URL から読み込む
    const readText = async (item, type) => {
        if (!item.types.includes(type)) return '';
        try { return await (await item.getType(type)).text(); } catch (_) { return ''; }
    };
    for (const item of items) {
        const url = findImageUrl({
            html: await readText(item, 'text/html'),
            uriList: await readText(item, 'text/uri-list'),
            text: await readText(item, 'text/plain'),
        });
        if (url) {
            loadImage(url, () => showToast(PASTED));
            return;
        }
    }

    // iPad などでは、埋め込み表示のときにボタンからは画像を受け取れないことがある。
    // 長押しの「ペースト」は別の経路で画像を受け取れるので、貼り付け枠を出す
    if (navigator.maxTouchPoints > 1 && !allTypes.some((t) => t.startsWith('text/'))) {
        openPasteSheet();
        return;
    }
    showToast(noImageMessage(allTypes), 8000);
}

function setupDragAndDrop() {
    let depth = 0;
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    window.addEventListener('dragenter', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth++;
        board.classList.add('drop-target');
    });
    window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('dragleave', () => {
        depth = Math.max(0, depth - 1);
        if (depth === 0) board.classList.remove('drop-target');
    });
    window.addEventListener('drop', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth = 0;
        board.classList.remove('drop-target');
        const file = extractImageFile(e.dataTransfer);
        if (file) loadImageFile(file, '画像を読み込みました');
        else showToast('画像ではないため読み込めません。');
    });
}

// =====================================================================
// 分割数の計算
// =====================================================================
function calculateGrid(target) {
    const aspect = image.width / image.height;
    // cols * rows ≈ target かつ ピースがなるべく正方形になるように
    let c = Math.max(2, Math.round(Math.sqrt(target * aspect)));
    let r = Math.max(2, Math.round(Math.sqrt(target / aspect)));
    const pieceAspect = (image.width / c) / (image.height / r);
    if (pieceAspect > 1.2 && c * r < target * 1.5) c++;
    else if (pieceAspect < 0.8 && c * r < target * 1.5) r++;
    return { c, r };
}

// 選択肢の表示を、読み込んだ画像での実際のピース数と分割に更新する
function updatePieceInfo() {
    for (const o of ui.difficulty.options) {
        if (!image) {
            o.textContent = `${o.value}ピース`;
            continue;
        }
        const { c, r } = calculateGrid(Number(o.value));
        o.textContent = `${c * r}ピース（${c}×${r}）`;
    }
}

// =====================================================================
// ピース形状
// =====================================================================
function generateEdges() {
    // 0 = 平ら, 1 = 凸, -1 = 凹
    const edges = [];
    for (let r = 0; r < rows; r++) {
        edges[r] = [];
        for (let c = 0; c < cols; c++) {
            edges[r][c] = {
                top: r === 0 ? 0 : -edges[r - 1][c].bottom,
                left: c === 0 ? 0 : -edges[r][c - 1].right,
                bottom: r === rows - 1 ? 0 : (Math.random() < 0.5 ? 1 : -1),
                right: c === cols - 1 ? 0 : (Math.random() < 0.5 ? 1 : -1),
            };
        }
    }
    return edges;
}

// ピースの輪郭。座標原点は凸部の余白分ずらした (tabSize, tabSize)
function buildPiecePath(e) {
    const path = new Path2D();
    const o = tabSize;
    path.moveTo(o, o);
    drawEdge(path, o, o, pieceW, 0, e.top);
    drawEdge(path, o + pieceW, o, pieceH, 1, e.right);
    drawEdge(path, o + pieceW, o + pieceH, pieceW, 2, e.bottom);
    drawEdge(path, o, o + pieceH, pieceH, 3, e.left);
    path.closePath();
    return path;
}

function drawEdge(path, sx, sy, len, dir, type) {
    // dir: 0=右へ, 1=下へ, 2=左へ, 3=上へ。type: 1=外向き凸, -1=内向き凹
    const dx = [1, 0, -1, 0][dir];
    const dy = [0, 1, 0, -1][dir];
    const nx = [0, 1, 0, -1][dir]; // 外向き法線
    const ny = [-1, 0, 1, 0][dir];

    if (type === 0) {
        path.lineTo(sx + dx * len, sy + dy * len);
        return;
    }

    const t = tabSize;
    const p = (f) => ({ x: sx + dx * len * f, y: sy + dy * len * f });
    const off = (pt, a) => ({ x: pt.x + nx * a * type, y: pt.y + ny * a * type });
    const L = (pt) => path.lineTo(pt.x, pt.y);
    const B = (a, b, c) => path.bezierCurveTo(a.x, a.y, b.x, b.y, c.x, c.y);

    const m = 0.5; // 凸部の中心位置（辺の中点）
    L(p(m - 0.15));
    B(off(p(m - 0.16), t * 0.15), off(p(m - 0.12), t * 0.85), off(p(m - 0.10), t));
    B(off(p(m - 0.16), t * 1.25), off(p(m + 0.16), t * 1.25), off(p(m + 0.10), t));
    B(off(p(m + 0.12), t * 0.85), off(p(m + 0.16), t * 0.15), p(m + 0.15));
    L(p(1));
}

// =====================================================================
// ゲーム開始・ピース生成
// =====================================================================
function startGame() {
    if (!image) return;

    completeView = null;
    ui.completeBar.hidden = true;
    gameImage = image;
    if (gameImageSrc && gameImageSrc !== imageSrc && gameImageSrc.startsWith('blob:')) {
        URL.revokeObjectURL(gameImageSrc);
    }
    gameImageSrc = imageSrc;
    const grid = calculateGrid(Number(ui.difficulty.value));
    cols = grid.c;
    rows = grid.r;

    // 完成サイズを盤面に収める（画像の縦横比を維持）
    const maxW = viewW * PUZZLE_FILL;
    const maxH = viewH * PUZZLE_FILL;
    const aspect = image.width / image.height;
    if (aspect > maxW / maxH) {
        puzzleW = maxW;
        puzzleH = maxW / aspect;
    } else {
        puzzleH = maxH;
        puzzleW = maxH * aspect;
    }
    pieceW = puzzleW / cols;
    pieceH = puzzleH / rows;
    tabSize = Math.min(pieceW, pieceH) * TAB_RATIO;

    // 大きな写真でも軽く扱えるよう、完成サイズに縮小した画像を作っておく
    boardImage = document.createElement('canvas');
    boardImage.width = Math.ceil(puzzleW * dpr);
    boardImage.height = Math.ceil(puzzleH * dpr);
    const bctx = boardImage.getContext('2d');
    bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(image, 0, 0, boardImage.width, boardImage.height);

    createPieces();
    scatterPieces();

    gameActive = true;
    dragging = null;
    resetTimer();
    updateProgress();
    ui.shuffleBtn.disabled = false;
    render();
}

function createPieces() {
    const edges = generateEdges();
    pieces = [];
    groups = new Map();
    renderOrder = [];
    nextGroupId = 0;

    // 凸部は辺から tabSize の約1.19倍まで張り出すため、先端が欠けないよう余白を取る
    const ext = tabSize * TAB_REACH;
    const pad = ext - tabSize + 2; // 張り出し + 縁の塗り足し分の余白
    const offW = pieceW + tabSize * 2 + pad * 2;
    const offH = pieceH + tabSize * 2 + pad * 2;
    const scale = boardImage.width / puzzleW;

    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const id = r * cols + c;
            const path = buildPiecePath(edges[r][c]);

            const off = document.createElement('canvas');
            off.width = Math.ceil(offW * dpr);
            off.height = Math.ceil(offH * dpr);
            const octx = off.getContext('2d');
            octx.scale(dpr, dpr);
            octx.translate(pad, pad);

            octx.save();
            octx.clip(path);
            // 画像の範囲外を参照しないよう、切り出し範囲をクランプ（Safari 対策）
            const x0 = Math.max(0, c * pieceW - ext);
            const y0 = Math.max(0, r * pieceH - ext);
            const x1 = Math.min(puzzleW, (c + 1) * pieceW + ext);
            const y1 = Math.min(puzzleH, (r + 1) * pieceH + ext);
            const destX = x0 - (c * pieceW - tabSize);
            const destY = y0 - (r * pieceH - tabSize);
            octx.drawImage(boardImage,
                x0 * scale, y0 * scale, (x1 - x0) * scale, (y1 - y0) * scale,
                destX, destY, x1 - x0, y1 - y0);
            octx.restore();

            // 縁を絵柄の続きで少し外側まで塗り足す（アンチエイリアスによる継ぎ目の透けを防ぐ）
            const ptn = octx.createPattern(boardImage, 'no-repeat');
            if (ptn && ptn.setTransform) {
                ptn.setTransform(new DOMMatrix()
                    .translate(-(c * pieceW - tabSize), -(r * pieceH - tabSize))
                    .scale(1 / scale));
                octx.lineWidth = EDGE_BLEED * 2;
                octx.lineJoin = 'round';
                octx.strokeStyle = ptn;
                octx.stroke(path);
            }

            const gid = nextGroupId++;
            pieces.push({ id, row: r, col: c, x: 0, y: 0, rotation: 0, groupId: gid, path, off, offW, offH, pad });
            groups.set(gid, new Set([id]));
            renderOrder.push(id);
        }
    }
}

function randomRotation() {
    return settings.rotation ? [0, 90, 180, 270][Math.floor(Math.random() * 4)] : 0;
}

function scatterPieces() {
    const margin = tabSize + 6;
    const w = Math.max(0, viewW - pieceW - margin * 2);
    const h = Math.max(0, viewH - pieceH - margin * 2);
    for (const p of pieces) {
        p.x = margin + Math.random() * w;
        p.y = margin + Math.random() * h;
        p.rotation = randomRotation();
    }
    shuffleArray(renderOrder);
}

// つながりを保ったまま、各グループを盤面内のランダムな位置へ
function shuffleGroups() {
    if (!gameActive) return;
    cancelDrag();
    if (!settings.rotation) resetRotations();
    const margin = tabSize + 6;
    for (const [gid, ids] of groups) {
        const b = groupBounds(gid);
        const bw = b.maxX - b.minX;
        const bh = b.maxY - b.minY;
        const tx = margin + Math.random() * Math.max(0, viewW - bw - margin * 2);
        const ty = margin + Math.random() * Math.max(0, viewH - bh - margin * 2);
        const dx = tx - b.minX;
        const dy = ty - b.minY;
        for (const id of ids) {
            pieces[id].x += dx;
            pieces[id].y += dy;
        }
        if (ids.size === 1 && settings.rotation) {
            pieces[ids.values().next().value].rotation = randomRotation();
        }
    }
    // 重なり順はグループ単位で混ぜる（グループのピースを連続して描くため）
    const order = [...groups.values()];
    shuffleArray(order);
    renderOrder = order.flatMap((ids) => renderOrder.filter((id) => ids.has(id)));
    render();
}

// 全グループを回転なし（0°）の向きへ戻す
function resetRotations() {
    for (const [gid, ids] of groups) {
        const first = pieces[ids.values().next().value];
        for (let i = 0; i < 3 && first.rotation !== 0; i++) rotateGroup(gid, true);
        clampGroupIntoView(gid);
    }
}

function shuffleArray(a) {
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
}

// =====================================================================
// 描画
// =====================================================================
function scheduleRender() {
    if (renderRequested) return;
    renderRequested = true;
    requestAnimationFrame(() => {
        renderRequested = false;
        render();
    });
}

function render() {
    if (dragging && staticLayer) {
        // ドラッグ中は、動かないピースを焼き込んだレイヤーの上に掴んだグループだけ描く
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(staticLayer, 0, 0);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const ids = groups.get(dragging.groupId);
        if (ids) {
            const list = renderOrder.filter((id) => ids.has(id)).map((id) => pieces[id]);
            drawPieceList(ctx, list, ids.size <= 40 ? SHADOW_LIFTED : null);
        }
        return;
    }
    drawScene(ctx, null);
}

function drawScene(c, excludeIds) {
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = settings.bgColor;
    c.fillRect(0, 0, viewW, viewH);

    if (!gameActive && pieces.length === 0) {
        drawIdleScreen(c);
        return;
    }

    if (completeView && gameImage) {
        drawCompleteView(c);
        return;
    }

    if (settings.ghost && boardImage) {
        const o = puzzleOrigin();
        c.save();
        c.globalAlpha = GHOST_OPACITY;
        c.drawImage(boardImage, o.x, o.y, puzzleW, puzzleH);
        c.restore();
        c.strokeStyle = 'rgba(255, 255, 255, 0.25)';
        c.lineWidth = 1;
        c.strokeRect(o.x, o.y, puzzleW, puzzleH);
    }

    // つながったグループごとにまとめて描く（グループ内のつなぎ目に影を落とさない）
    let run = [];
    for (const id of renderOrder) {
        if (excludeIds && excludeIds.has(id)) continue;
        const p = pieces[id];
        if (run.length && run[0].groupId !== p.groupId) {
            drawPieceList(c, run, SHADOW_RESTING);
            run = [];
        }
        run.push(p);
    }
    if (run.length) drawPieceList(c, run, SHADOW_RESTING);
}

const SHADOW_RESTING = { color: 'rgba(0, 0, 0, 0.35)', blur: 4, x: 1.5, y: 1.5 };
const SHADOW_LIFTED = { color: 'rgba(0, 0, 0, 0.5)', blur: 10, x: 3, y: 4 };

// 1回目: 影付きで描く。2回目: 影なしで上書きし、グループ内に落ちた影を消す
function drawPieceList(c, list, shadow) {
    for (const p of list) drawPiece(c, p, shadow);
    if (shadow && list.length > 1) {
        for (const p of list) drawPiece(c, p, null);
    }
}

function drawIdleScreen(c) {
    const dark = isDarkColor(settings.bgColor);
    const ink = dark ? 'rgba(245, 245, 247, 0.92)' : 'rgba(29, 29, 31, 0.9)';
    const ink2 = dark ? 'rgba(235, 235, 245, 0.6)' : 'rgba(60, 60, 67, 0.6)';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    if (image) {
        // プレビュー（角丸・影付き）
        const s = Math.min(viewW * 0.68 / image.width, (viewH * 0.68 - 40) / image.height);
        const w = image.width * s;
        const h = image.height * s;
        const x = (viewW - w) / 2;
        const y = (viewH - h) / 2 - 24;
        const r = Math.min(18, w / 8, h / 8);
        c.save();
        c.shadowColor = 'rgba(0, 0, 0, 0.35)';
        c.shadowBlur = 30;
        c.shadowOffsetY = 10;
        c.beginPath();
        c.roundRect ? c.roundRect(x, y, w, h, r) : c.rect(x, y, w, h);
        c.fillStyle = '#000';
        c.fill();
        c.restore();
        c.save();
        c.beginPath();
        c.roundRect ? c.roundRect(x, y, w, h, r) : c.rect(x, y, w, h);
        c.clip();
        c.drawImage(image, x, y, w, h);
        c.restore();
        c.fillStyle = ink2;
        c.font = `500 15px ${UI_FONT}`;
        c.fillText('ピース数を選んで「開始」を押してください', viewW / 2, y + h + 32);
    } else {
        c.fillStyle = ink;
        c.font = `600 22px ${UI_FONT}`;
        c.fillText('ジグソーパズル', viewW / 2, viewH / 2 - 16);
        c.fillStyle = ink2;
        c.font = `400 15px ${UI_FONT}`;
        c.fillText('画像をコピーして「画像を貼り付け」を押してください', viewW / 2, viewH / 2 + 16);
    }
}

function isDarkColor(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return true;
    const n = parseInt(m[1], 16);
    const lum = 0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
    return lum < 140;
}

function drawPiece(c, p, shadow) {
    c.save();
    if (p.rotation !== 0) {
        const cx = p.x + pieceW / 2;
        const cy = p.y + pieceH / 2;
        c.translate(cx, cy);
        c.rotate((p.rotation * Math.PI) / 180);
        c.translate(-cx, -cy);
    }
    if (shadow) {
        c.shadowColor = shadow.color;
        c.shadowBlur = shadow.blur;
        c.shadowOffsetX = shadow.x;
        c.shadowOffsetY = shadow.y;
    }
    c.drawImage(p.off, p.x - tabSize - p.pad, p.y - tabSize - p.pad, p.offW, p.offH);
    c.restore();
}

function buildStaticLayer(excludeIds) {
    if (!staticLayer) staticLayer = document.createElement('canvas');
    if (staticLayer.width !== canvas.width || staticLayer.height !== canvas.height) {
        staticLayer.width = canvas.width;
        staticLayer.height = canvas.height;
    }
    drawScene(staticLayer.getContext('2d'), excludeIds);
}

// =====================================================================
// 操作
// =====================================================================
function canvasPos(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

function hitTest(x, y) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    try {
        for (let i = renderOrder.length - 1; i >= 0; i--) {
            const p = pieces[renderOrder[i]];
            let lx = x, ly = y;
            if (p.rotation !== 0) {
                // 点をピースのローカル座標（回転前）へ戻す
                const cx = p.x + pieceW / 2;
                const cy = p.y + pieceH / 2;
                const v = rotateVec(x - cx, y - cy, -p.rotation);
                lx = cx + v.x;
                ly = cy + v.y;
            }
            if (ctx.isPointInPath(p.path, lx - p.x + tabSize, ly - p.y + tabSize)) return p;
        }
        return null;
    } finally {
        ctx.restore();
    }
}

function onPointerDown(e) {
    if (!gameActive) return;
    if (dragging) {
        // 最初の指（isPrimary）で新しく触れた = 前の指はもう離れているのに終了の通知が来なかった。
        // 残っている掴み状態を終わらせてから、新しい操作を受け付ける
        if (!e.isPrimary || e.pointerId === dragging.pointerId && e.pointerType !== 'mouse') return;
        cancelDrag();
    }
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 2) return;

    const pos = canvasPos(e);
    const piece = hitTest(pos.x, pos.y);
    if (!piece) return;
    e.preventDefault();
    ensureTimer();

    // 右クリックで回転
    if (e.button === 2) {
        if (settings.rotation) {
            rotateGroup(piece.groupId);
            afterMove(piece.groupId);
        }
        return;
    }

    try {
        startDrag(e, piece, pos);
    } catch (err) {
        // 途中で失敗しても掴み状態を残さない
        dragging = null;
        canvas.classList.remove('dragging');
        throw err;
    }
}

function startDrag(e, piece, pos) {
    dragging = {
        groupId: piece.groupId,
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        lastX: pos.x,
        lastY: pos.y,
        startX: pos.x,
        startY: pos.y,
        startTime: performance.now(),
        moved: false,
    };
    try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* 無視 */ }

    // 掴んだグループを最前面へ
    const ids = groups.get(piece.groupId);
    renderOrder = [...renderOrder.filter((id) => !ids.has(id)), ...renderOrder.filter((id) => ids.has(id))];

    buildStaticLayer(ids);
    canvas.classList.add('dragging');
    render();
}

function onPointerMove(e) {
    if (!dragging || e.pointerId !== dragging.pointerId) return;
    e.preventDefault();

    // 高頻度の入力（Apple Pencil 等）はまとめて取得されるため、最新位置だけ使う
    const pos = canvasPos(e);
    const dx = pos.x - dragging.lastX;
    const dy = pos.y - dragging.lastY;
    dragging.lastX = pos.x;
    dragging.lastY = pos.y;
    if (Math.hypot(pos.x - dragging.startX, pos.y - dragging.startY) > TAP_MAX_MOVE) {
        dragging.moved = true;
    }

    const ids = groups.get(dragging.groupId);
    if (!ids) {
        cancelDrag();
        return;
    }
    for (const id of ids) {
        pieces[id].x += dx;
        pieces[id].y += dy;
    }
    scheduleRender();
}

// 掴んでいるピースを、その場で離したことにする
function cancelDrag() {
    if (!dragging) return;
    const d = dragging;
    dragging = null;
    canvas.classList.remove('dragging');
    try { canvas.releasePointerCapture(d.pointerId); } catch (_) { /* 無視 */ }
    if (groups.has(d.groupId)) afterMove(d.groupId);
    else render();
}

function onPointerUp(e) {
    if (!dragging || e.pointerId !== dragging.pointerId) return;
    const d = dragging;
    dragging = null;
    canvas.classList.remove('dragging');
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* 無視 */ }

    // タッチ・ペンのタップで回転（回転モード時）
    const isTap = !d.moved && performance.now() - d.startTime < TAP_MAX_MS;
    if (isTap && settings.rotation && d.pointerType !== 'mouse' && e.type === 'pointerup') {
        rotateGroup(d.groupId);
    }
    if (groups.has(d.groupId)) afterMove(d.groupId);
    else render();
}

function afterMove(groupId) {
    clampGroupIntoView(groupId);
    const finalId = checkSnap(groupId);
    updateProgress();
    render();
    if (groups.size === 1 && gameActive) onComplete();
    return finalId;
}

// ===== 回転 =====
function rotateVec(x, y, deg) {
    switch (((deg % 360) + 360) % 360) {
        case 90: return { x: -y, y: x };
        case 180: return { x: -x, y: -y };
        case 270: return { x: y, y: -x };
        default: return { x, y };
    }
}

// グループ全体を中心まわりに時計回りへ90°回転
function rotateGroup(groupId, silent = false) {
    const ids = groups.get(groupId);
    if (!ids) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of ids) {
        const p = pieces[id];
        const cx = p.x + pieceW / 2, cy = p.y + pieceH / 2;
        minX = Math.min(minX, cx); maxX = Math.max(maxX, cx);
        minY = Math.min(minY, cy); maxY = Math.max(maxY, cy);
    }
    const gx = (minX + maxX) / 2;
    const gy = (minY + maxY) / 2;
    for (const id of ids) {
        const p = pieces[id];
        const v = rotateVec(p.x + pieceW / 2 - gx, p.y + pieceH / 2 - gy, 90);
        p.x = gx + v.x - pieceW / 2;
        p.y = gy + v.y - pieceH / 2;
        p.rotation = (p.rotation + 90) % 360;
    }
    if (!silent) playSnapSound(900, 0.05);
}

// ===== スナップ =====
function checkSnap(groupId) {
    const threshold = Math.min(pieceW, pieceH) * SNAP_RATIO;
    let gid = groupId;
    let snapped = true;
    let any = false;

    while (snapped) {
        snapped = false;
        for (const id of groups.get(gid)) {
            const p = pieces[id];
            for (const n of neighbors(p)) {
                if (n.groupId === gid || n.rotation !== p.rotation) continue;

                // 隣のピースから見た、本来あるべき中心位置（回転を考慮）
                const v = rotateVec((p.col - n.col) * pieceW, (p.row - n.row) * pieceH, n.rotation);
                const dx = n.x + v.x - p.x;
                const dy = n.y + v.y - p.y;
                if (Math.hypot(dx, dy) < threshold) {
                    for (const gidPiece of groups.get(gid)) {
                        pieces[gidPiece].x += dx;
                        pieces[gidPiece].y += dy;
                    }
                    gid = mergeGroups(gid, n.groupId);
                    snapped = any = true;
                    break;
                }
            }
            if (snapped) break;
        }
    }
    if (any) playSnapSound();
    return gid;
}

function neighbors(p) {
    const res = [];
    if (p.row > 0) res.push(pieces[p.id - cols]);
    if (p.row < rows - 1) res.push(pieces[p.id + cols]);
    if (p.col > 0) res.push(pieces[p.id - 1]);
    if (p.col < cols - 1) res.push(pieces[p.id + 1]);
    return res;
}

function mergeGroups(a, b) {
    const ga = groups.get(a);
    const gb = groups.get(b);
    const [keepId, keep, drop, dropId] = ga.size >= gb.size ? [a, ga, gb, b] : [b, gb, ga, a];
    for (const id of drop) {
        pieces[id].groupId = keepId;
        keep.add(id);
    }
    groups.delete(dropId);
    // 合体したグループを最前面へ
    renderOrder = [...renderOrder.filter((id) => !keep.has(id)), ...renderOrder.filter((id) => keep.has(id))];
    return keepId;
}

// ===== 盤面外に出たグループを戻す =====
function groupBounds(groupId) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of groups.get(groupId)) {
        const p = pieces[id];
        const swap = p.rotation % 180 !== 0;
        const hw = (swap ? pieceH : pieceW) / 2;
        const hh = (swap ? pieceW : pieceH) / 2;
        const cx = p.x + pieceW / 2, cy = p.y + pieceH / 2;
        minX = Math.min(minX, cx - hw); maxX = Math.max(maxX, cx + hw);
        minY = Math.min(minY, cy - hh); maxY = Math.max(maxY, cy + hh);
    }
    return { minX, minY, maxX, maxY };
}

function clampGroupIntoView(groupId) {
    // 少なくとも一部（keep px）が画面内に残るようにする
    const keep = Math.min(pieceW, pieceH) * 0.6;
    const b = groupBounds(groupId);
    let dx = 0, dy = 0;
    if (b.maxX < keep) dx = keep - b.maxX;
    else if (b.minX > viewW - keep) dx = viewW - keep - b.minX;
    if (b.maxY < keep) dy = keep - b.maxY;
    else if (b.minY > viewH - keep) dy = viewH - keep - b.minY;
    if (dx || dy) {
        for (const id of groups.get(groupId)) {
            pieces[id].x += dx;
            pieces[id].y += dy;
        }
    }
}

// =====================================================================
// 進捗・タイマー・完成
// =====================================================================
function updateProgress() {
    const total = pieces.length - 1;
    const done = pieces.length - groups.size;
    const pct = total > 0 ? Math.floor((done / total) * 100) : 0;
    ui.progress.textContent = `${pct}%`;
    ui.progressBar.style.width = `${pct}%`;
    ui.status.title = `${done} / ${total} 接続`;
    ui.status.hidden = pieces.length === 0;
}

function resetTimer() {
    stopTimer();
    timerStart = 0;
    timerElapsed = 0;
    ui.timer.textContent = formatTime(0);
}

function ensureTimer() {
    if (timerInterval) return;
    timerStart = Date.now() - timerElapsed;
    timerInterval = setInterval(() => {
        timerElapsed = Date.now() - timerStart;
        ui.timer.textContent = formatTime(timerElapsed);
    }, 250);
}

function stopTimer() {
    if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
        timerElapsed = Date.now() - timerStart;
    }
}

function formatTime(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function onComplete() {
    gameActive = false;
    stopTimer();
    ui.timer.textContent = formatTime(timerElapsed);
    ui.shuffleBtn.disabled = true;

    // 完成位置（中央・回転なし）へ揃え、そこから絵を盤面いっぱいに拡大して見せる
    const o = puzzleOrigin();
    for (const p of pieces) {
        p.x = o.x + p.col * pieceW;
        p.y = o.y + p.row * pieceH;
        p.rotation = 0;
    }
    completeView = { start: performance.now(), from: { x: o.x, y: o.y, w: puzzleW, h: puzzleH } };
    animateComplete();
    playCompleteSound();

    ui.clearTime.textContent = formatTime(timerElapsed);
    ui.clearPieces.textContent = pieces.length;
    ui.status.hidden = true;
    setTimeout(() => { if (completeView) ui.completeBar.hidden = false; }, 450);
}

const COMPLETE_ANIM_MS = 700;

function animateComplete() {
    render();
    if (completeView && performance.now() - completeView.start < COMPLETE_ANIM_MS) {
        requestAnimationFrame(animateComplete);
    }
}

// 完成画像を盤面に収まる最大サイズで配置する（下部の完成バーの分は空ける）
function completeTargetRect() {
    const marginX = 24, top = 20, bottom = 92;
    const aw = Math.max(1, viewW - marginX * 2);
    const ah = Math.max(1, viewH - top - bottom);
    const s = Math.min(aw / gameImage.width, ah / gameImage.height);
    const w = gameImage.width * s;
    const h = gameImage.height * s;
    return { x: (viewW - w) / 2, y: top + (ah - h) / 2, w, h };
}

function drawCompleteView(c) {
    const t = Math.min(1, (performance.now() - completeView.start) / COMPLETE_ANIM_MS);
    const e = 1 - Math.pow(1 - t, 3); // ease-out
    const a = completeView.from;
    const b = completeTargetRect();
    const x = a.x + (b.x - a.x) * e;
    const y = a.y + (b.y - a.y) * e;
    const w = a.w + (b.w - a.w) * e;
    const h = a.h + (b.h - a.h) * e;
    const r = 14 * e;

    c.save();
    c.shadowColor = 'rgba(0, 0, 0, 0.4)';
    c.shadowBlur = 36 * e;
    c.shadowOffsetY = 12 * e;
    roundRectPath(c, x, y, w, h, r);
    c.fillStyle = '#000';
    c.fill();
    c.restore();

    c.save();
    roundRectPath(c, x, y, w, h, r);
    c.clip();
    c.imageSmoothingQuality = 'high';
    c.drawImage(gameImage, x, y, w, h);
    c.restore();
}

function roundRectPath(c, x, y, w, h, r) {
    c.beginPath();
    if (c.roundRect) c.roundRect(x, y, w, h, r);
    else c.rect(x, y, w, h);
}

// ===== ページ内ダイアログ・通知（alert / confirm は埋め込み環境で使えないことがあるため） =====
function showConfirm(message, onOk) {
    const modal = $('confirmModal');
    $('confirmText').textContent = message;
    modal.classList.add('show');
    const close = () => {
        modal.classList.remove('show');
        $('confirmOk').onclick = null;
        $('confirmCancel').onclick = null;
    };
    $('confirmOk').onclick = () => { close(); onOk(); };
    $('confirmCancel').onclick = close;
}

let toastTimer = null;
function showToast(message, duration = 3000) {
    const el = $('toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

// =====================================================================
// 効果音・全画面
// =====================================================================
function getAudio() {
    if (!settings.sound) return null;
    try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') audioCtx.resume();
        return audioCtx;
    } catch (_) {
        return null;
    }
}

function tone(ac, freq, start, dur, vol) {
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    osc.connect(gain);
    gain.connect(ac.destination);
    gain.gain.setValueAtTime(vol, start);
    gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
    osc.start(start);
    osc.stop(start + dur);
}

function playSnapSound(freq = 600, dur = 0.1) {
    const ac = getAudio();
    if (ac) tone(ac, freq, ac.currentTime, dur, 0.25);
}

function playCompleteSound() {
    const ac = getAudio();
    if (!ac) return;
    [523, 659, 784, 1047].forEach((f, i) => tone(ac, f, ac.currentTime + i * 0.15, 0.4, 0.2));
}

function toggleFullscreen() {
    const el = document.documentElement;
    if (!(document.fullscreenElement || document.webkitFullscreenElement)) {
        (el.requestFullscreen || el.webkitRequestFullscreen)?.call(el)?.catch?.(() => {});
    } else {
        (document.exitFullscreen || document.webkitExitFullscreen)?.call(document);
    }
}

document.addEventListener('DOMContentLoaded', init);
