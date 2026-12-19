/**
 * Taraguchi-10 開局ルールの純粋ロジックモジュール。
 *
 * 盤面状態に依存しない計算（着手可能範囲、盤面の対称性、珠型の判定と AI 用の定型手）をまとめる。
 * バックエンド（対局進行）とフロントエンド（着手の事前チェック・表示）の両方から利用する。
 *
 * ルール概要:
 * - 1手目: 天元。以後、各手の後に相手は手番（色）の交換を選べる
 * - 2手目: 中央 3×3、3手目: 中央 5×5、4手目: 中央 7×7
 * - 5手目: 黒は「中央 9×9 に1手打つ（相手は交換可）」か「盤上どこでも10個の5手目を提示し、白が1つ選ぶ」
 * - 提示する5手目は互いに対称（同型）であってはならない
 */

import { BOARD_SIZE } from '../config/constants.js';

export const OPENING_RULES = Object.freeze({
    STANDARD: 'standard',
    TARAGUCHI10: 'taraguchi10'
});

export const TARAGUCHI_OFFER_COUNT = 10;
export const TARAGUCHI_FIFTH_SINGLE_RADIUS = 4;
// AI が5手目を1手だけ打つとき、黒勝率がこの範囲の候補からランダムに選ぶ
export const TARAGUCHI_SINGLE_MIN_WIN_RATE = 0.3;
export const TARAGUCHI_SINGLE_MAX_WIN_RATE = 0.7;
const WIN_RATE_SCALE = 200;
const CENTER = Math.floor(BOARD_SIZE / 2);

export function normalizeOpeningRule(value) {
    return value === OPENING_RULES.TARAGUCHI10 ? OPENING_RULES.TARAGUCHI10 : OPENING_RULES.STANDARD;
}

export function getOpeningRuleLabel(rule) {
    return normalizeOpeningRule(rule) === OPENING_RULES.TARAGUCHI10 ? 'Taraguchi-10' : '標準連珠';
}

/**
 * moveNumber 手目に許される中央からの距離（チェビシェフ距離）。制限がなければ null。
 * 5手目は「9×9 に1手打つ」を選んだ場合のみ制限がかかる。
 */
export function getTaraguchiAreaRadius(moveNumber, fifthMode = null) {
    if (moveNumber >= 1 && moveNumber <= 4) return moveNumber - 1;
    if (moveNumber === 5 && fifthMode === 'single') return TARAGUCHI_FIFTH_SINGLE_RADIUS;
    return null;
}

/**
 * 開局の途中（5手未満）の局面として続けられるか。
 * 黒から交互に打たれていて、各手がその手の着手範囲に入っていること。
 */
export function isResumableOpening(moves) {
    if (!Array.isArray(moves) || moves.length === 0 || moves.length >= 5) return false;
    const seen = new Set();
    return moves.every((m, i) => {
        const x = Number(m.x), y = Number(m.y), color = Number(m.color);
        const key = `${x},${y}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return color === (i % 2 === 0 ? 1 : 2) && isInsideArea(x, y, getTaraguchiAreaRadius(i + 1));
    });
}

export function isInsideArea(x, y, radius) {
    if (radius === null || radius === undefined) return true;
    return Math.abs(x - CENTER) <= radius && Math.abs(y - CENTER) <= radius;
}

/** 着手範囲の表示名（翻訳辞書に登録されている固定フレーズ）。 */
export function getAreaSizeLabel(radius) {
    if (radius === null || radius === undefined) return '制限なし';
    const size = radius * 2 + 1;
    return radius === 0 ? '天元' : `中央${size}×${size}`;
}

export function scoreToWinRate(score) {
    const value = Number(score);
    if (!Number.isFinite(value)) return 0.5;
    const clamped = Math.max(-30000, Math.min(30000, value));
    return 1 / (1 + Math.exp(-clamped / WIN_RATE_SCALE));
}

// ---------------------------------------------------------
// 座標変換（天元中心の回転・反転 8 通り）
// 相対座標 (dx, dy) は dy が「上方向」を正とする。盤面座標は y が下方向。
// ---------------------------------------------------------

const TRANSFORMS = [
    ([a, b]) => [a, b],
    ([a, b]) => [-b, a],
    ([a, b]) => [-a, -b],
    ([a, b]) => [b, -a],
    ([a, b]) => [-a, b],
    ([a, b]) => [a, -b],
    ([a, b]) => [b, a],
    ([a, b]) => [-b, -a]
];

export function toRelative(x, y) {
    return [x - CENTER, CENTER - y];
}

export function fromRelative([dx, dy]) {
    return { x: CENTER + dx, y: CENTER - dy };
}

function samePoint(a, b) {
    return a[0] === b[0] && a[1] === b[1];
}

function isInsideBoard(x, y) {
    return x >= 0 && x < BOARD_SIZE && y >= 0 && y < BOARD_SIZE;
}

function buildBoard(moves) {
    const board = Array.from({ length: BOARD_SIZE }, () => Array(BOARD_SIZE).fill(0));
    for (const move of moves || []) {
        if (isInsideBoard(move.x, move.y)) board[move.y][move.x] = move.color;
    }
    return board;
}

/** 局面（石の色を含む）を保つ変換の一覧を返す。恒等変換を必ず含む。 */
export function getPositionSymmetries(moves) {
    const stones = (moves || []).map(m => ({ rel: toRelative(m.x, m.y), color: m.color }));
    return TRANSFORMS.filter(transform => stones.every(stone => {
        const mapped = fromRelative(transform(stone.rel));
        return stones.some(other => other.color === stone.color
            && fromRelative(other.rel).x === mapped.x
            && fromRelative(other.rel).y === mapped.y);
    }));
}

/** 2点が現局面の対称性によって同型になるかどうか。 */
export function arePointsSymmetric(p, q, symmetries) {
    if (p.x === q.x && p.y === q.y) return true;
    const relP = toRelative(p.x, p.y);
    return symmetries.some(transform => {
        const mapped = fromRelative(transform(relP));
        return mapped.x === q.x && mapped.y === q.y;
    });
}

/** 提示済みの5手目と同型になる点を返す（なければ null）。 */
export function findSymmetricOffer(offers, point, moves) {
    const symmetries = getPositionSymmetries(moves);
    return (offers || []).find(offer => arePointsSymmetric(offer, point, symmetries)) || null;
}

/**
 * 5手目提示用の探索で、同型の点を重複して挙げないようにブロックする点の一覧。
 * 各対称軌道から1点だけ残し、それ以外をブロックする。
 */
export function getSymmetricDuplicateBlocks(moves) {
    const symmetries = getPositionSymmetries(moves);
    if (symmetries.length <= 1) return [];
    const board = buildBoard(moves);
    const kept = [];
    const blocks = [];
    for (let y = 0; y < BOARD_SIZE; y++) {
        for (let x = 0; x < BOARD_SIZE; x++) {
            if (board[y][x] !== 0) continue;
            const point = { x, y };
            if (kept.some(k => arePointsSymmetric(k, point, symmetries))) blocks.push(point);
            else kept.push(point);
        }
    }
    return blocks;
}

/** 指定範囲の外にある空点（エンジン探索でブロックする点）。 */
export function getOutsideAreaBlocks(moves, radius) {
    if (radius === null || radius === undefined) return [];
    const board = buildBoard(moves);
    const blocks = [];
    for (let y = 0; y < BOARD_SIZE; y++) {
        for (let x = 0; x < BOARD_SIZE; x++) {
            if (board[y][x] === 0 && !isInsideArea(x, y, radius)) blocks.push({ x, y });
        }
    }
    return blocks;
}

/** 指定した点以外の空点すべて（提示された5手目から選ぶ探索用）。 */
/**
 * 点とその同型（対称）の点をすべて返す。
 * エンジンは同型の手を1つにまとめて扱うことがあるため、残したい点は同型の点ごと残す必要がある。
 */
export function expandWithSymmetricPoints(points, moves) {
    const symmetries = getPositionSymmetries(moves);
    const seen = new Set();
    const result = [];
    for (const p of points || []) {
        const rel = toRelative(p.x, p.y);
        for (const transform of symmetries) {
            const q = fromRelative(transform(rel));
            const key = `${q.x},${q.y}`;
            if (!isInsideBoard(q.x, q.y) || seen.has(key)) continue;
            seen.add(key);
            result.push(q);
        }
    }
    return result;
}

/** 候補を評価順に並べたまま、同型（対称）の重複を除く。 */
export function dedupeSymmetricCandidates(candidates, moves) {
    const symmetries = getPositionSymmetries(moves);
    const kept = [];
    for (const c of candidates || []) {
        if (kept.some(k => arePointsSymmetric(k, c, symmetries))) continue;
        kept.push(c);
    }
    return kept;
}

export function hasPositionSymmetry(moves) {
    return getPositionSymmetries(moves).length > 1;
}

export function getBlocksExcept(moves, allowedPoints) {
    const board = buildBoard(moves);
    const allowed = new Set((allowedPoints || []).map(p => `${p.x},${p.y}`));
    const blocks = [];
    for (let y = 0; y < BOARD_SIZE; y++) {
        for (let x = 0; x < BOARD_SIZE; x++) {
            if (board[y][x] === 0 && !allowed.has(`${x},${y}`)) blocks.push({ x, y });
        }
    }
    return blocks;
}

/**
 * 5手目の提示内容を検証する。問題があればエラーコード、なければ null。
 * - 'offer-count': 個数が足りない／多い
 * - 'offer-point': 置けない点を含む
 * - 'offer-symmetric': 同型（対称）になる点を含む
 */
export function validateFifthOffers(offers, moves) {
    if (!Array.isArray(offers) || offers.length !== TARAGUCHI_OFFER_COUNT) {
        return 'offer-count';
    }
    const board = buildBoard(moves);
    const symmetries = getPositionSymmetries(moves);
    for (let i = 0; i < offers.length; i++) {
        const p = offers[i];
        if (!p || !Number.isInteger(p.x) || !Number.isInteger(p.y) || !isInsideBoard(p.x, p.y) || board[p.y][p.x] !== 0) {
            return 'offer-point';
        }
        for (let j = 0; j < i; j++) {
            if (arePointsSymmetric(offers[j], p, symmetries)) return 'offer-symmetric';
        }
    }
    return null;
}

// ---------------------------------------------------------
// 珠型（26種）と推奨4手目
// 黒1 = 天元 (0,0)。直接打ち: 白2 = (0,1)、間接打ち: 白2 = (1,1)。
// fourth は白4の推奨位置（相対座標）。
// ---------------------------------------------------------

const DIRECT_WHITE = [0, 1];
const INDIRECT_WHITE = [1, 1];

export const OPENING_PATTERNS = Object.freeze([
    { id: 'D1', name: '寒星', white: DIRECT_WHITE, third: [0, 2], fourth: [[0, 3], [1, 2], [2, 2], [1, 1], [2, 1], [1, 0], [2, 0], [0, -1], [1, -1]] },
    { id: 'D2', name: '渓月', white: DIRECT_WHITE, third: [1, 2], fourth: [[-1, 2], [2, 2], [-1, 1], [1, 1], [2, 1], [1, 0], [2, 0], [1, -1], [2, -1]] },
    { id: 'D3', name: '疎星', white: DIRECT_WHITE, third: [2, 2], fourth: [[1, 3], [1, 2], [-1, 1], [1, 1], [2, 1], [1, 0], [2, 0], [-1, -1], [1, -1]] },
    { id: 'D4', name: '花月', white: DIRECT_WHITE, third: [1, 1], fourth: [[1, 0], [-1, -1]] },
    { id: 'D5', name: '残月', white: DIRECT_WHITE, third: [2, 1], fourth: [[1, 2], [-1, 1], [-1, 0], [1, 0], [2, 0], [-1, -1], [1, -1], [2, -1]] },
    { id: 'D6', name: '雨月', white: DIRECT_WHITE, third: [1, 0], fourth: [[-1, 1], [1, 1], [2, 1], [-1, 0], [2, 0], [-1, -1], [0, -1], [1, -1]] },
    { id: 'D7', name: '金星', white: DIRECT_WHITE, third: [2, 0], fourth: [[1, 2], [-1, 1], [1, 1], [2, 1], [-1, 0], [1, 0], [3, 0], [-1, -1], [1, -1], [2, -1]] },
    { id: 'D8', name: '松月', white: DIRECT_WHITE, third: [0, -1], fourth: [[0, 2], [1, 2], [1, 1], [2, 1], [1, 0], [2, 0], [1, -1], [2, -1], [0, -2], [1, -2], [0, -3]] },
    { id: 'D9', name: '丘月', white: DIRECT_WHITE, third: [1, -1], fourth: [[-1, 1], [-1, 0], [2, -1]] },
    { id: 'D10', name: '新月', white: DIRECT_WHITE, third: [2, -1], fourth: [[1, 2], [-2, 1], [-1, 1], [1, 1], [2, 1], [-1, 0], [2, 0], [-2, -1], [-1, -1]] },
    { id: 'D11', name: '瑞星', white: DIRECT_WHITE, third: [0, -2], fourth: [[0, 2], [1, 2], [1, 1], [2, 1], [1, 0], [2, 0], [0, -1], [1, -1], [2, -1], [1, -2], [2, -2], [0, -3]] },
    { id: 'D12', name: '山月', white: DIRECT_WHITE, third: [1, -2], fourth: [[-1, 2], [1, 2], [-2, 1], [-1, 1], [1, 1], [2, 1], [-2, 0], [-1, 0], [1, 0], [-2, -1], [-1, -1], [2, -1], [-1, -2], [2, -2]] },
    { id: 'D13', name: '遊星', white: DIRECT_WHITE, third: [2, -2], fourth: [[-1, 3], [-1, 2], [0, 2], [1, 2], [-2, 1], [1, 1], [2, 1], [2, 0], [-2, -1], [-1, -1], [1, -1]] },
    { id: 'I1', name: '長星', white: INDIRECT_WHITE, third: [2, 2], fourth: [[-1, 3], [0, 3], [1, 3], [3, 3], [-2, 2], [-1, 2], [0, 2], [1, 2], [-2, 1], [-1, 1], [0, 1], [-2, 0], [-1, 0], [-1, -1]] },
    { id: 'I2', name: '峡月', white: INDIRECT_WHITE, third: [2, 1], fourth: [[0, 2], [1, 2], [1, 0], [2, 0], [1, -1], [2, -1], [3, -1]] },
    { id: 'I3', name: '恒星', white: INDIRECT_WHITE, third: [2, 0], fourth: [[1, 2], [-1, 1], [0, 1], [2, 1], [3, 1], [-1, 0], [1, 0], [3, 0], [0, -1], [1, -1], [2, -1], [1, -2]] },
    { id: 'I4', name: '水月', white: INDIRECT_WHITE, third: [2, -1], fourth: [[1, 2], [-1, 1], [0, 1], [2, 1], [-1, 0], [1, 0], [2, 0], [0, -1], [1, -1], [3, -1], [1, -2]] },
    { id: 'I5', name: '流星', white: INDIRECT_WHITE, third: [2, -2], fourth: [[1, 3], [-1, 2], [0, 2], [1, 2], [-1, 1], [0, 1], [2, 1], [-2, 0], [-1, 0], [1, 0], [2, 0], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [0, -2], [1, -2], [3, -2], [1, -3]] },
    { id: 'I6', name: '雲月', white: INDIRECT_WHITE, third: [1, 0], fourth: [[-1, 1], [0, 1], [2, 1], [-1, 0], [2, 0], [0, -1]] },
    { id: 'I7', name: '浦月', white: INDIRECT_WHITE, third: [1, -1], fourth: [[-1, 1], [2, 0], [0, -2]] },
    { id: 'I8', name: '嵐月', white: INDIRECT_WHITE, third: [1, -2], fourth: [[0, 2], [1, 2], [-1, 1], [0, 1], [2, 1], [-1, 0], [1, 0], [2, 0], [2, -1], [0, -2]] },
    { id: 'I9', name: '銀月', white: INDIRECT_WHITE, third: [0, -1], fourth: [[0, 2], [-1, 1], [0, 1], [2, 1], [1, 0], [2, 0], [1, -1], [0, -2]] },
    { id: 'I10', name: '明星', white: INDIRECT_WHITE, third: [0, -2], fourth: [[1, 2], [-1, 1], [0, 1], [2, 1], [-1, 0], [1, 0], [0, -1], [1, -1]] },
    { id: 'I11', name: '斜月', white: INDIRECT_WHITE, third: [-1, -1], fourth: [[-1, 2], [0, 2], [1, 2], [0, 1]] },
    { id: 'I12', name: '名月', white: INDIRECT_WHITE, third: [-1, -2], fourth: [[-1, 2], [0, 2], [1, 2], [-1, 1], [0, 1], [2, 1], [-1, 0], [1, 0], [2, 0], [1, -1], [2, -1]] },
    { id: 'I13', name: '彗星', white: INDIRECT_WHITE, third: [-2, -2], fourth: [[-1, 3], [0, 3], [1, 3], [-2, 2], [2, 2], [-2, 1], [-1, 1], [-1, 0]] }
]);

/**
 * 5手目を1手だけ打つときの選択。黒勝率が min〜max の候補からランダムに選ぶ。
 * 該当がなければ黒勝率 50% に最も近い候補を返す。candidates の score は黒から見た評価値。
 */
export function pickBalancedFifthMove(candidates, random = Math.random,
    min = TARAGUCHI_SINGLE_MIN_WIN_RATE, max = TARAGUCHI_SINGLE_MAX_WIN_RATE) {
    const valid = (candidates || []).filter(c => c && Number.isInteger(c.x) && Number.isInteger(c.y));
    if (valid.length === 0) return null;
    const inRange = valid.filter(c => {
        const rate = scoreToWinRate(c.score);
        return rate >= min && rate <= max;
    });
    if (inRange.length > 0) return { ...pickRandom(inRange, random), inRange: true };
    const closest = valid.reduce((best, c) =>
        Math.abs(scoreToWinRate(c.score) - 0.5) < Math.abs(scoreToWinRate(best.score) - 0.5) ? c : best);
    return { ...closest, inRange: false };
}

function pickRandom(list, random = Math.random) {
    if (!list || list.length === 0) return null;
    return list[Math.floor(random() * list.length)];
}

function isCenterMove(move) {
    return move && move.x === CENTER && move.y === CENTER;
}

/** AI の2手目: 天元の真上（直接）か右上（間接）。 */
export function pickAiSecondMove(random = Math.random) {
    return fromRelative(random() < 0.5 ? DIRECT_WHITE : INDIRECT_WHITE);
}

/** 2手目に一致させる変換の一覧（直接/間接の別も返す）。 */
function getSecondMoveTransforms(moves) {
    if (!moves || moves.length < 2 || !isCenterMove(moves[0])) return null;
    const second = toRelative(moves[1].x, moves[1].y);
    const canonical = (Math.abs(second[0]) + Math.abs(second[1]) === 1) ? DIRECT_WHITE
        : (Math.abs(second[0]) === 1 && Math.abs(second[1]) === 1 ? INDIRECT_WHITE : null);
    if (!canonical) return null;
    const transforms = TRANSFORMS.filter(t => samePoint(t(canonical), second));
    return { canonical, transforms };
}

/** AI の3手目: 2手目の形（直接/間接）に合う珠型からランダムに選ぶ。 */
export function pickAiThirdMove(moves, random = Math.random) {
    const info = getSecondMoveTransforms(moves);
    if (!info || info.transforms.length === 0) return null;
    const board = buildBoard(moves);
    const patterns = OPENING_PATTERNS.filter(p => samePoint(p.white, info.canonical));
    const pattern = pickRandom(patterns, random);
    if (!pattern) return null;
    const transform = pickRandom(info.transforms, random);
    const point = fromRelative(transform(pattern.third));
    if (!isInsideBoard(point.x, point.y) || board[point.y][point.x] !== 0) return null;
    return { ...point, pattern };
}

/** 現在の3手が26珠型のどれか（回転・反転を含む）を判定する。 */
export function identifyOpeningPattern(moves) {
    if (!moves || moves.length < 3 || !isCenterMove(moves[0])) return null;
    if (moves[0].color !== 1 || moves[1].color !== 2 || moves[2].color !== 1) return null;
    const second = toRelative(moves[1].x, moves[1].y);
    const third = toRelative(moves[2].x, moves[2].y);
    for (const pattern of OPENING_PATTERNS) {
        const transforms = TRANSFORMS.filter(t => samePoint(t(pattern.white), second) && samePoint(t(pattern.third), third));
        if (transforms.length > 0) return { pattern, transforms };
    }
    return null;
}

/**
 * AI の4手目: 珠型ごとの推奨4手目からランダムに選ぶ。
 * 回転・反転した局面にも対応し、局面が対称なら鏡像側の候補も含める。
 * 該当する珠型がない、または候補が置けない場合は null。
 */
export function getAiFourthMoveCandidates(moves, radius = 3) {
    const match = identifyOpeningPattern(moves);
    if (!match) return [];
    const board = buildBoard(moves);
    const seen = new Set();
    const candidates = [];
    for (const transform of match.transforms) {
        for (const rel of match.pattern.fourth) {
            const point = fromRelative(transform(rel));
            const key = `${point.x},${point.y}`;
            if (seen.has(key)) continue;
            seen.add(key);
            if (!isInsideBoard(point.x, point.y) || board[point.y][point.x] !== 0) continue;
            if (!isInsideArea(point.x, point.y, radius)) continue;
            candidates.push(point);
        }
    }
    return candidates;
}

export function pickAiFourthMove(moves, random = Math.random) {
    const candidates = getAiFourthMoveCandidates(moves);
    const picked = pickRandom(candidates, random);
    if (!picked) return null;
    return { ...picked, pattern: identifyOpeningPattern(moves)?.pattern || null };
}
