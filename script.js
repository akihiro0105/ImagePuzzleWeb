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
const MAX_DPR = 2;             // 描画解像度の上限（iPad の負荷対策）
const STORAGE_KEY = 'jigsaw-settings';

// ===== DOM =====
const $ = (id) => document.getElementById(id);
const canvas = $('gameCanvas');
const ctx = canvas.getContext('2d');
const board = $('board');
const ui = {
    imageFile: $('imageFile'),
    imageUrl: $('imageUrl'),
    loadUrlBtn: $('loadUrlBtn'),
    pasteBtn: $('pasteBtn'),
    difficulty: $('difficulty'),
    pieceInfo: $('pieceInfo'),
    startBtn: $('startBtn'),
    shuffleBtn: $('shuffleBtn'),
    ghostToggle: $('ghostToggle'),
    ghostOpacity: $('ghostOpacity'),
    rotationToggle: $('rotationToggle'),
    soundToggle: $('soundToggle'),
    bgColor: $('bgColor'),
    fullscreenBtn: $('fullscreenBtn'),
    timer: $('timer'),
    progress: $('progress'),
    toolbar: $('toolbar'),
    toggleToolbar: $('toggleToolbar'),
    modal: $('completeModal'),
    completeImage: $('completeImage'),
    clearTime: $('clearTime'),
    clearPieces: $('clearPieces'),
    playAgainBtn: $('playAgainBtn'),
    closeModalBtn: $('closeModalBtn'),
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
    ghostOpacity: 35,
    rotation: false,
    sound: true,
    bgColor: '#2b3240',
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
    ui.imageFile.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) loadImageFile(file);
        e.target.value = '';
    });
    ui.loadUrlBtn.addEventListener('click', loadImageUrl);
    ui.imageUrl.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadImageUrl(); });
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
    ui.ghostOpacity.addEventListener('input', () => {
        settings.ghostOpacity = Number(ui.ghostOpacity.value); saveSettings(); render();
    });
    ui.rotationToggle.addEventListener('change', () => {
        settings.rotation = ui.rotationToggle.checked; saveSettings();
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
    ui.playAgainBtn.addEventListener('click', () => { hideModal(); startGame(); });
    ui.closeModalBtn.addEventListener('click', hideModal);

    // ポインタ操作（マウス・タッチ・ペンを統一）
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('lostpointercapture', onPointerUp);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    // 古い iOS でのスクロール・バウンス対策
    canvas.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', () => setTimeout(handleResize, 150));
    if (window.ResizeObserver) new ResizeObserver(handleResize).observe(board);

    handleResize();
}

// ===== Settings =====
function loadSettings() {
    try {
        Object.assign(settings, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'));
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
    ui.ghostOpacity.value = settings.ghostOpacity;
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
        showToast('画像ファイルを選択してください。');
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

function loadImageUrl() {
    const url = ui.imageUrl.value.trim();
    if (!url) return;
    loadImage(url);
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
                const how = navigator.maxTouchPoints > 1
                    ? '画像を長押しして「コピー」してから貼り付ける'
                    : '画像を右クリック→「画像をコピー」してから貼り付ける';
                showToast('この表示環境ではインターネット上の画像をURLで読み込めません。' +
                    `${how}か、保存して「画像を選択」してください。`, 8000);
            } else if (/^https?:/i.test(src)) {
                showToast('画像を読み込めませんでした。URLが画像そのもの（.jpg / .png など）を指しているか確認してください。', 6000);
            } else {
                showToast('画像の読み込みに失敗しました。');
            }
        }, 50);
    };
    img.src = src;
}

// 貼り付け・ドロップされたデータから画像（ファイル / <img> の URL / URL テキスト）を取り出す
function extractImage(dt, { allowPlainText = true } = {}) {
    if (!dt) return null;
    const file = [...(dt.files || [])].find((f) => f.type.startsWith('image/')) ||
        [...(dt.items || [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile();
    if (file) return { file };

    // Web ページからのコピー・ドラッグでは HTML の <img src> として渡されることが多い
    const html = dt.getData('text/html');
    if (html) {
        const img = new DOMParser().parseFromString(html, 'text/html').querySelector('img[src]');
        const url = img && img.getAttribute('src');
        if (url && /^(https?:|data:image\/)/i.test(url)) return { url };
    }

    const uriList = (dt.getData('text/uri-list') || '').split(/\r?\n/).find((l) => l && !l.startsWith('#'));
    if (uriList && /^(https?:|data:image\/)/i.test(uriList.trim())) return { url: uriList.trim() };

    if (allowPlainText) {
        const text = (dt.getData('text/plain') || dt.getData('text') || '').trim();
        if (/^(https?:\/\/\S+|data:image\/\S+)$/i.test(text)) return { url: text };
    }
    return null;
}

function loadExtracted(found, message) {
    if (found.file) {
        loadImageFile(found.file, message);
    } else {
        if (!found.url.startsWith('data:')) ui.imageUrl.value = found.url;
        loadImage(found.url, () => showToast(message));
    }
}

// クリップボードの画像を取り出す（Ctrl+V / ⌘V / 長押しペースト）
function setupPaste() {
    document.addEventListener('paste', (e) => {
        const t = e.target;
        const inInput = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;
        // 入力欄へのただの文字の貼り付けは通常どおり（画像や <img> を含む場合だけ横取り）
        const found = extractImage(e.clipboardData, { allowPlainText: !inInput });
        if (!found) return;
        e.preventDefault();
        loadExtracted(found, '貼り付けた画像を読み込みました');
    });

    ui.pasteBtn.addEventListener('click', pasteFromClipboard);
}

async function pasteFromClipboard() {
    try {
        if (!navigator.clipboard?.read) throw new Error('unsupported');
        for (const item of await navigator.clipboard.read()) {
            const type = item.types.find((t) => t.startsWith('image/'));
            if (type) {
                const blob = await item.getType(type);
                loadImageFile(new File([blob], 'clipboard', { type }), '貼り付けた画像を読み込みました');
                return;
            }
        }
        showToast('クリップボードに画像がありません。');
    } catch (_) {
        const mac = /Mac|iPhone|iPad/.test(navigator.platform) || navigator.maxTouchPoints > 1;
        showToast(navigator.maxTouchPoints > 1
            ? '画像URL欄を長押しして「ペースト」で貼り付けてください。'
            : `${mac ? '⌘' : 'Ctrl'}+V で画像を貼り付けてください。`);
    }
}

function setupDragAndDrop() {
    let depth = 0;
    const accepts = (e) => {
        const types = [...(e.dataTransfer?.types || [])];
        return types.includes('Files') || types.includes('text/uri-list') || types.includes('text/html');
    };
    window.addEventListener('dragenter', (e) => {
        if (!accepts(e)) return;
        e.preventDefault();
        depth++;
        board.classList.add('drop-target');
    });
    window.addEventListener('dragover', (e) => { if (accepts(e)) e.preventDefault(); });
    window.addEventListener('dragleave', () => {
        depth = Math.max(0, depth - 1);
        if (depth === 0) board.classList.remove('drop-target');
    });
    window.addEventListener('drop', (e) => {
        if (!accepts(e)) return;
        e.preventDefault();
        depth = 0;
        board.classList.remove('drop-target');
        const found = extractImage(e.dataTransfer);
        if (found) loadExtracted(found, '画像を読み込みました');
        else showToast('ドロップされたデータから画像が見つかりませんでした。');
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

function updatePieceInfo() {
    if (!image) {
        ui.pieceInfo.textContent = '-';
        return;
    }
    const { c, r } = calculateGrid(Number(ui.difficulty.value));
    ui.pieceInfo.textContent = `${c}×${r} = ${c * r}ピース`;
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

    hideModal();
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

    const pad = 1; // 輪郭線の欠け防止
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
            const x0 = Math.max(0, c * pieceW - tabSize);
            const y0 = Math.max(0, r * pieceH - tabSize);
            const x1 = Math.min(puzzleW, (c + 1) * pieceW + tabSize);
            const y1 = Math.min(puzzleH, (r + 1) * pieceH + tabSize);
            const destX = x0 - (c * pieceW - tabSize);
            const destY = y0 - (r * pieceH - tabSize);
            octx.drawImage(boardImage,
                x0 * scale, y0 * scale, (x1 - x0) * scale, (y1 - y0) * scale,
                destX, destY, x1 - x0, y1 - y0);
            octx.restore();

            // 輪郭線とハイライトで立体感を出す
            octx.lineWidth = 1.2;
            octx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
            octx.stroke(path);
            octx.save();
            octx.clip(path);
            octx.translate(0.8, 0.8);
            octx.lineWidth = 1;
            octx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
            octx.stroke(path);
            octx.restore();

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
    shuffleArray(renderOrder);
    render();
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
        const withShadow = ids && ids.size <= 40;
        for (const id of renderOrder) {
            if (ids && ids.has(id)) drawPiece(ctx, pieces[id], withShadow, true);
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

    if (settings.ghost && boardImage) {
        const o = puzzleOrigin();
        c.save();
        c.globalAlpha = settings.ghostOpacity / 100;
        c.drawImage(boardImage, o.x, o.y, puzzleW, puzzleH);
        c.restore();
        c.strokeStyle = 'rgba(255, 255, 255, 0.25)';
        c.lineWidth = 1;
        c.strokeRect(o.x, o.y, puzzleW, puzzleH);
    }

    for (const id of renderOrder) {
        if (excludeIds && excludeIds.has(id)) continue;
        drawPiece(c, pieces[id], true, false);
    }
}

function drawIdleScreen(c) {
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    if (image) {
        const s = Math.min(viewW * 0.7 / image.width, viewH * 0.7 / image.height);
        const w = image.width * s;
        const h = image.height * s;
        c.save();
        c.globalAlpha = 0.85;
        c.drawImage(image, (viewW - w) / 2, (viewH - h) / 2 - 16, w, h);
        c.restore();
        c.fillStyle = '#ddd';
        c.font = 'bold 16px sans-serif';
        c.fillText('難易度を選んで「開始」を押してください', viewW / 2, (viewH + h) / 2 + 8);
    } else {
        c.fillStyle = '#aaa';
        c.font = '18px sans-serif';
        c.fillText('「画像を選択」、画像のドロップ、または貼り付けで始めましょう', viewW / 2, viewH / 2);
    }
}

function drawPiece(c, p, withShadow, highlight) {
    c.save();
    if (p.rotation !== 0) {
        const cx = p.x + pieceW / 2;
        const cy = p.y + pieceH / 2;
        c.translate(cx, cy);
        c.rotate((p.rotation * Math.PI) / 180);
        c.translate(-cx, -cy);
    }
    if (withShadow) {
        c.shadowColor = highlight ? 'rgba(0, 0, 0, 0.5)' : 'rgba(0, 0, 0, 0.35)';
        c.shadowBlur = highlight ? 10 : 4;
        c.shadowOffsetX = highlight ? 3 : 1.5;
        c.shadowOffsetY = highlight ? 4 : 1.5;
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
    if (!gameActive || dragging) return;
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

    for (const id of groups.get(dragging.groupId)) {
        pieces[id].x += dx;
        pieces[id].y += dy;
    }
    scheduleRender();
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
    afterMove(d.groupId);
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
function rotateGroup(groupId) {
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
    playSnapSound(900, 0.05);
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
    ui.progress.textContent = total > 0 ? `${Math.floor((done / total) * 100)}%` : '0%';
    ui.progress.title = `${done} / ${total} 接続`;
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

    // 完成位置（中央・回転なし）へ揃える
    const o = puzzleOrigin();
    for (const p of pieces) {
        p.x = o.x + p.col * pieceW;
        p.y = o.y + p.row * pieceH;
        p.rotation = 0;
    }
    render();
    playCompleteSound();

    ui.completeImage.src = gameImageSrc;
    ui.clearTime.textContent = formatTime(timerElapsed);
    ui.clearPieces.textContent = pieces.length;
    setTimeout(() => ui.modal.classList.add('show'), 600);
}

function hideModal() {
    ui.modal.classList.remove('show');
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
