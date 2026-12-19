/**
 * Taraguchi-10 開局の進行制御モジュール（バックエンド側）。
 *
 * 1〜5手目の着手範囲、各手の後の交換（スワップ）判断、5手目の「9×9 に1手」／「10個提示」の分岐を管理する。
 * app-core / game/session からは数か所のフックで呼ばれるだけで、エンジン探索・タイマー・通知は ctx 経由で行う。
 * レンダラーへは文章ではなく状態コード（phase / aiTask / event / error）を送り、表示文はレンダラー側で組み立てる。
 *
 * AI の振る舞い:
 * - 交換判断: 50% の確率で交換する
 * - 2手目: 天元の真上か右上
 * - 3手目: 26 珠型からランダム
 * - 4手目: 珠型ごとの指定座標（回転・反転に対応、7×7 外は除外）からランダム。候補がなければ 7×7 内でエンジン探索
 * - 5手目（黒）: 50% で「10個提示」、50% で「9×9 に1手」を選ぶ（4手目の後に交換する選択肢もあるため）。
 *   提示: YXNBEST 10 の上位10手（同型は除く）を提示。10手そろわなければ1手打ちに切り替える
 *   1手: 9×9 に絞って YXNBEST 10 で探索し、黒勝率 30〜70% の候補からランダムに1手
 * - 5手目の選択（白）: 提示された点に絞って探索し、黒にとって最も評価の低い点を選ぶ
 */

import * as GameState from '../state/game-state.js';
import { toNotation } from './board.js';
import {
    OPENING_RULES,
    TARAGUCHI_OFFER_COUNT,
    getBlocksExcept,
    getOutsideAreaBlocks,
    dedupeSymmetricCandidates,
    expandWithSymmetricPoints,
    findSymmetricOffer,
    hasPositionSymmetry,
    getTaraguchiAreaRadius,
    isInsideArea,
    isResumableOpening,
    normalizeOpeningRule,
    pickBalancedFifthMove,
    pickAiFourthMove,
    pickAiSecondMove,
    pickAiThirdMove,
    scoreToWinRate,
    validateFifthOffers
} from './taraguchi.js';

const AI_FIXED_MOVE_DELAY_MS = 600;
const AI_SWAP_DECISION_DELAY_MS = 900;
const AI_SWAP_PROBABILITY = 0.5;
// AI が黒の5手目で「10個提示」を選ぶ確率（残りは 9×9 に1手）
const AI_OFFER_PROBABILITY = 0.5;
// 提示できなかったとき、1手打ちのための探索をやり直すのに最低限必要な残り時間
const SINGLE_FIFTH_MIN_SEARCH_MS = 2500;

export function createTaraguchiController(ctx) {
    let state = null;
    let sessionSeq = 0;

    // ---------------------------------------------------------
    // 状態の基本操作
    // ---------------------------------------------------------

    function start(rule, initialStones = []) {
        sessionSeq++;
        const normalized = normalizeOpeningRule(rule);
        const stones = initialStones || [];
        // 石がある局面からは、開局の途中（5手未満・範囲内）のときだけ開局を続ける
        if (normalized !== OPENING_RULES.TARAGUCHI10 || (stones.length > 0 && !isResumableOpening(stones))) {
            state = null;
            return false;
        }
        state = {
            session: sessionSeq,
            fifthMode: null,   // null | 'single' | 'offer'
            pending: null,     // null | {type:'swap',decider} | {type:'fifth-choice'} | {type:'offer-input'} | {type:'choose-offer',chooser}
            offers: [],
            openingDone: false,
            aiTask: null,      // AI が何をしているか: 'move' | 'swap' | 'offer' | 'choose'
            event: null        // 直前に起きたこと: {type:'swap'|'offer'|'choose', ...}
        };
        log('開局ルールで対局を開始します');
        return true;
    }

    function stop() {
        const wasActive = Boolean(state);
        sessionSeq++;
        state = null;
        if (wasActive) ctx.sendToRenderer('taraguchi_state', { active: false });
    }

    const isActive = () => Boolean(state);
    const isOpeningActive = () => Boolean(state) && !state.openingDone;

    function isCurrent(session) {
        return state && state.session === session && ctx.getGameRunning() && !ctx.getGameEnded();
    }

    function isAiColor(color) {
        return ctx.getAiVsAi() || color === ctx.getAiColorGlobal();
    }

    function getHumanColor() {
        return ctx.getAiVsAi() ? 0 : ctx.getGlobalPlayerColor();
    }

    /** 表示用の「誰が」: 'ai' | 'player'（観戦時は 'ai'） */
    function actorOf(color) {
        return isAiColor(color) ? 'ai' : 'player';
    }

    function log(text) {
        ctx.broadcastLog(`[Taraguchi-10] ${text}`);
    }

    /** color を持っている側の時計だけを動かす。 */
    function runClockForColor(color) {
        const playerTimer = ctx.getPlayerTimer();
        const rapfiTimer = ctx.getRapfiTimer();
        const useRapfiTimer = usesRapfiTimer(color);
        const active = useRapfiTimer ? rapfiTimer : playerTimer;
        const other = useRapfiTimer ? playerTimer : rapfiTimer;
        if (other && other.isRunning) other.stop();
        if (active && !active.isRunning) active.start();
    }

    /** 一手N秒では、交換判断などの後で実際に着手を考え始める時点から時計を数え直す。 */
    function restartPerMoveClock(color) {
        const timer = usesRapfiTimer(color) ? ctx.getRapfiTimer() : ctx.getPlayerTimer();
        if (!timer || timer.mode !== 'perMove') return;
        if (timer.isRunning) timer.stop();
        timer.start();
    }

    function remainingFor(color) {
        const timer = usesRapfiTimer(color) ? ctx.getRapfiTimer() : ctx.getPlayerTimer();
        return timer ? timer.getCurrentRemaining() : Infinity;
    }

    function usesRapfiTimer(color) {
        return ctx.getAiVsAi() ? color === 2 : isAiColor(color);
    }

    function currentAreaRadius() {
        if (!isOpeningActive()) return null;
        const moveNumber = GameState.getMoveHistory().length + 1;
        const radius = getTaraguchiAreaRadius(moveNumber, state.fifthMode);
        if (radius !== null) return radius;
        // 交換・5手目の選び方の判断中に盤へ打つと「交換しない／9×9 に1手」として扱うので、その範囲を示す
        const deciding = state.pending?.type === 'fifth-choice'
            || (state.pending?.type === 'swap' && state.pending.decider === 'player');
        if (deciding && moveNumber === 5 && !state.fifthMode) return getTaraguchiAreaRadius(5, 'single');
        return null;
    }

    // ---------------------------------------------------------
    // レンダラーへの通知
    // ---------------------------------------------------------

    function describePhase() {
        const nextColor = GameState.getNextColor();
        const pending = state.pending;

        if (state.openingDone) return { phase: 'done', clockColor: nextColor };
        if (pending?.type === 'swap') {
            return { phase: pending.decider === 'player' ? 'swap' : 'ai', clockColor: nextColor };
        }
        if (pending?.type === 'fifth-choice') return { phase: 'fifth-choice', clockColor: 1 };
        if (pending?.type === 'offer-input') return { phase: 'offer-input', clockColor: 1 };
        if (pending?.type === 'choose-offer') {
            return { phase: pending.chooser === 'player' ? 'choose-offer' : 'ai', clockColor: 2 };
        }
        if (!isAiColor(nextColor)) return { phase: 'player-move', clockColor: nextColor };
        return { phase: 'ai', clockColor: nextColor };
    }

    function notify(extra = {}) {
        if (!state) return;
        const { phase, clockColor } = describePhase();
        const playerTimer = ctx.getPlayerTimer();
        const rapfiTimer = ctx.getRapfiTimer();
        const moves = GameState.getMoveHistory();
        ctx.sendToRenderer('taraguchi_state', {
            active: true,
            phase,
            aiTask: phase === 'ai' ? state.aiTask : null,
            event: state.event,
            moveHistory: moves,
            moveNumber: moves.length + 1,
            nextColor: GameState.getNextColor(),
            playerColor: getHumanColor(),
            aiColor: ctx.getAiColorGlobal(),
            isAiVsAi: ctx.getAiVsAi(),
            areaRadius: currentAreaRadius(),
            fifthMode: state.fifthMode,
            offers: state.offers.map(p => ({ x: p.x, y: p.y })),
            offerCount: TARAGUCHI_OFFER_COUNT,
            activeSide: usesRapfiTimer(clockColor) ? 'rapfi' : 'player',
            playerTime: playerTimer ? playerTimer.getCurrentRemaining() : 0,
            aiTime: rapfiTimer ? rapfiTimer.getCurrentRemaining() : 0,
            error: null,
            ...extra
        });
    }

    /** 直前に起きたこと。直後の1手までは表示し続ける。 */
    function setEvent(event) {
        if (!state) return;
        state.event = event ? { ...event, atMove: GameState.getMoveHistory().length } : null;
    }

    // ---------------------------------------------------------
    // 進行
    // ---------------------------------------------------------

    /** 次の手番（または判断）を開始する。交換判断などの保留がない状態で呼ぶ。 */
    function beginTurn() {
        if (!state || !ctx.getGameRunning() || ctx.getGameEnded()) return;
        const moves = GameState.getMoveHistory();
        const nextColor = GameState.getNextColor();

        if (moves.length >= 5) {
            state.openingDone = true;
            state.pending = null;
            state.offers = [];
            state.aiTask = null;
            log('開局終了。以降は通常の対局です');
            notify();
            // 5手目後の交換判断に使った時間を、6手目の持ち時間に持ち越さない
            restartPerMoveClock(nextColor);
            ctx.resumeNormalTurn(nextColor);
            return;
        }

        runClockForColor(nextColor);
        restartPerMoveClock(nextColor);
        if (isAiColor(nextColor)) {
            if (ctx.getAiVsAi()) ctx.setAiColorGlobal(nextColor);
            aiOpeningMove(moves.length, nextColor);
            return;
        }

        ctx.setRapfiThinking(false);
        state.aiTask = null;
        state.pending = (moves.length === 4 && !state.fifthMode) ? { type: 'fifth-choice' } : null;
        notify();
    }

    /** 1手が盤上に置かれた直後に呼ぶ（AI・プレイヤー共通）。 */
    function afterMove() {
        if (!isOpeningActive()) return;
        const len = GameState.getMoveHistory().length;
        if (state.event && state.event.atMove < len - 1) setEvent(null);
        if (len <= 4 || (len === 5 && state.fifthMode === 'single')) {
            requestSwap(len);
            return;
        }
        beginTurn();
    }

    function requestSwap(moveNumber) {
        const nextColor = GameState.getNextColor();
        runClockForColor(nextColor);
        ctx.setRapfiThinking(false);

        if (isAiColor(nextColor)) {
            state.pending = { type: 'swap', decider: 'ai', moveNumber };
            state.aiTask = 'swap';
            notify();
            const session = state.session;
            const boardKey = GameState.getBoardKey();
            setTimeout(() => {
                if (!isCurrent(session) || GameState.getBoardKey() !== boardKey) return;
                if (state.pending?.type !== 'swap' || state.pending.decider !== 'ai') return;
                applySwap(Math.random() < AI_SWAP_PROBABILITY, nextColor);
            }, AI_SWAP_DECISION_DELAY_MS);
            return;
        }

        state.pending = { type: 'swap', decider: 'player', moveNumber };
        state.aiTask = null;
        notify();
    }

    function applySwap(swapped, deciderColor) {
        if (!state || state.pending?.type !== 'swap') return;
        const who = actorOf(deciderColor);
        state.pending = null;

        if (swapped && !ctx.getAiVsAi()) {
            const humanColor = ctx.getGlobalPlayerColor();
            ctx.setGlobalPlayerColor(ctx.getAiColorGlobal());
            ctx.setAiColorGlobal(humanColor);
        }
        log(`${who === 'ai' ? 'AI' : 'プレイヤー'}は黒白を交換${swapped ? 'しました' : 'しませんでした'}`);
        setEvent({ type: 'swap', who, swapped });
        beginTurn();
    }

    // ---------------------------------------------------------
    // AI の開局手
    // ---------------------------------------------------------

    function aiOpeningMove(len, color) {
        ctx.setRapfiThinking(true);
        state.aiTask = (len === 4 && state.fifthMode !== 'single') ? 'offer' : 'move';
        notify();

        if (len === 0) return playFixedMove({ x: 7, y: 7 });
        if (len === 1) return playFixedMove(pickAiSecondMove());
        if (len === 2) {
            const third = pickAiThirdMove(GameState.getMoveHistory());
            if (third) {
                log(`3手目: ${third.pattern.name} (${toNotation(third.x, third.y)})`);
                return playFixedMove(third);
            }
            return ctx.startEngineSearch(color);
        }
        if (len === 3) {
            const fourth = pickAiFourthMove(GameState.getMoveHistory());
            if (fourth) {
                log(`4手目: ${fourth.pattern?.name || ''} (${toNotation(fourth.x, fourth.y)})`);
                return playFixedMove(fourth);
            }
            log('4手目の指定座標が使えないため 7×7 内で探索します');
            return ctx.startEngineSearch(color);
        }
        // len === 4: 黒の5手目。提示するか1手打つかを半々で決める
        if (!state.fifthMode) {
            state.fifthMode = Math.random() < AI_OFFER_PROBABILITY ? 'offer' : 'single';
            state.aiTask = state.fifthMode === 'offer' ? 'offer' : 'move';
            log(state.fifthMode === 'offer' ? '5手目は10個提示します' : '5手目は9×9 内に1手打ちます');
            notify();
        }
        return ctx.startEngineSearch(color);
    }

    function playFixedMove(point) {
        const session = state.session;
        const boardKey = GameState.getBoardKey();
        setTimeout(() => {
            if (!isCurrent(session) || GameState.getBoardKey() !== boardKey) return;
            ctx.playRapfiMove(point.x, point.y);
        }, AI_FIXED_MOVE_DELAY_MS);
    }

    /** 開局中の AI 探索に付けるオプション（purpose / ブロック点 / nbest）。 */
    function getSearchOptions() {
        if (!isOpeningActive()) return null;
        const moves = GameState.getMoveHistory();
        const len = moves.length;

        if (state.pending?.type === 'choose-offer' && state.pending.chooser === 'ai') {
            return {
                purpose: 'choose5',
                nbest: state.offers.length,
                // 提示点と同型の点は残す（エンジンが同型の手を1つにまとめても候補が消えないように）
                blocks: getBlocksExcept(moves, expandWithSymmetricPoints(state.offers, moves))
            };
        }
        if (len === 4 && state.fifthMode === 'offer') {
            // 同型の点をブロックするとエンジンが結果を返さなくなるため、ブロックせずに
            // 対称な局面では多めに候補を出させ、同型の重複は結果側で取り除く
            return {
                purpose: 'offer5',
                nbest: hasPositionSymmetry(moves) ? TARAGUCHI_OFFER_COUNT * 2 : TARAGUCHI_OFFER_COUNT,
                blocks: []
            };
        }
        if (len === 4 && state.fifthMode === 'single' && isAiColor(GameState.getNextColor())) {
            // 9×9 外を除いて10候補を出させる
            const blocks = getOutsideAreaBlocks(moves, getTaraguchiAreaRadius(5, 'single'));
            return { purpose: 'single5', nbest: TARAGUCHI_OFFER_COUNT, blocks };
        }
        const radius = getTaraguchiAreaRadius(len + 1, state.fifthMode);
        if (radius === null) return null;
        return { purpose: 'move', blocks: getOutsideAreaBlocks(moves, radius) };
    }

    function sortedCandidates(candidates) {
        const board = GameState.getServerBoard();
        const seen = new Set();
        return (candidates || [])
            .filter(c => c && Number.isInteger(c.x) && Number.isInteger(c.y) && board[c.y]?.[c.x] === 0)
            .sort((a, b) => b.score - a.score)
            .filter(c => {
                const key = `${c.x},${c.y}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
    }

    /** offer5 / single5 / choose5 の探索が終わったときに呼ぶ。 */
    function onSearchComplete(purpose, candidates) {
        if (!isOpeningActive()) return;
        if (purpose === 'offer5') return handleOfferSearchResult(candidates);
        if (purpose === 'single5') return handleSingleFifthSearchResult(candidates);
        if (purpose === 'choose5') return handleChooseSearchResult(candidates);
    }

    function handleOfferSearchResult(candidates) {
        const sorted = dedupeSymmetricCandidates(sortedCandidates(candidates), GameState.getMoveHistory());
        const top = sorted.slice(0, TARAGUCHI_OFFER_COUNT);
        const rates = top.map(c => Math.round(scoreToWinRate(c.score) * 100));

        if (top.length === TARAGUCHI_OFFER_COUNT && !validateFifthOffers(top, GameState.getMoveHistory())) {
            state.fifthMode = 'offer';
            state.offers = top.map(c => ({ x: c.x, y: c.y }));
            log(`5手目提示: ${top.map((c, i) => `${toNotation(c.x, c.y)}(${rates[i]}%)`).join(' ')}`);
            setEvent({ type: 'offer', who: actorOf(1) });
            requestOfferChoice();
            return;
        }

        state.fifthMode = 'single';
        state.aiTask = 'move';
        log(`提示する候補が10手そろわなかったため（${top.length}手）、9×9 内に1手打ちます`);
        // 時間が足りなければ、同じ探索結果の 9×9 内の候補から選ぶ
        const radius = getTaraguchiAreaRadius(5, 'single');
        const inArea = sorted.filter(c => isInsideArea(c.x, c.y, radius));
        if (remainingFor(1) < SINGLE_FIFTH_MIN_SEARCH_MS) {
            handleSingleFifthSearchResult(inArea);
            return;
        }
        notify();
        ctx.startEngineSearch(1);
    }

    function handleSingleFifthSearchResult(candidates) {
        const radius = getTaraguchiAreaRadius(5, 'single');
        const inArea = sortedCandidates(candidates).filter(c => isInsideArea(c.x, c.y, radius));
        const picked = pickBalancedFifthMove(inArea);
        const rates = inArea.map(c => `${toNotation(c.x, c.y)}(${Math.round(scoreToWinRate(c.score) * 100)}%)`).join(' ');
        if (!picked) {
            log('5手目の候補が得られなかったため、範囲内の空点に打ちます');
            const fallback = constrainAiMove(-1, -1, []);
            ctx.playRapfiMove(fallback.x, fallback.y);
            return;
        }
        log(`5手目候補: ${rates} → ${toNotation(picked.x, picked.y)}${picked.inRange ? '' : '（30〜70%の候補なし・50%に最も近い手）'}`);
        ctx.playRapfiMove(picked.x, picked.y);
    }

    function requestOfferChoice() {
        const whiteIsAi = isAiColor(2);
        state.pending = { type: 'choose-offer', chooser: whiteIsAi ? 'ai' : 'player' };
        runClockForColor(2);
        if (whiteIsAi) {
            ctx.setAiColorGlobal(2);
            state.aiTask = 'choose';
            notify();
            ctx.startEngineSearch(2);
            return;
        }
        ctx.setRapfiThinking(false);
        state.aiTask = null;
        notify();
    }

    function handleChooseSearchResult(candidates) {
        const offers = state.offers;
        const moves = GameState.getMoveHistory();
        // 同型の点で評価が返ってきた場合も、対応する提示点の評価として扱う
        const evaluated = [];
        for (const c of sortedCandidates(candidates)) {
            const offer = findSymmetricOffer(offers, c, moves);
            if (offer && !evaluated.some(e => e.x === offer.x && e.y === offer.y)) {
                evaluated.push({ x: offer.x, y: offer.y, score: c.score });
            }
        }
        const picked = evaluated.length > 0
            ? evaluated[evaluated.length - 1]
            : offers[Math.floor(Math.random() * offers.length)];
        const rate = picked.score !== undefined ? `（黒勝率 ${Math.round(scoreToWinRate(picked.score) * 100)}%）` : '';
        log(`白は5手目に ${toNotation(picked.x, picked.y)} を選択${rate}`);
        placeChosenFifth(picked, actorOf(2));
    }

    function placeChosenFifth(point, who) {
        state.pending = null;
        state.offers = [];
        if (!ctx.applyOpeningStone(point.x, point.y, 1)) {
            notify({ error: 'offer-point' });
            return;
        }
        setEvent({ type: 'choose', who, x: point.x, y: point.y });
        beginTurn();
    }

    /** AI の着手が開局範囲外だった場合に範囲内の手へ置き換える。 */
    function constrainAiMove(x, y, candidates) {
        const radius = currentAreaRadius();
        if (radius === null || isInsideArea(x, y, radius)) return { x, y };
        const inArea = sortedCandidates(candidates).find(c => isInsideArea(c.x, c.y, radius));
        if (inArea) return { x: inArea.x, y: inArea.y };
        const board = GameState.getServerBoard();
        for (let r = 0; r <= radius; r++) {
            for (let dy = -r; dy <= r; dy++) {
                for (let dx = -r; dx <= r; dx++) {
                    const px = 7 + dx, py = 7 + dy;
                    if (board[py]?.[px] === 0) return { x: px, y: py };
                }
            }
        }
        return { x, y };
    }

    // ---------------------------------------------------------
    // プレイヤー操作
    // ---------------------------------------------------------

    /**
     * プレイヤーの着手を検証する。問題があればエラーコード（'not-now' | 'outside-area'）。
     * 交換の判断中に打った場合は「交換しない」、5手目の選び方の判断中なら「9×9 に1手」として受け付ける。
     */
    function validatePlayerMove(x, y) {
        if (!isOpeningActive()) return null;
        if (isAiColor(GameState.getNextColor())) return 'not-now';
        const pending = state.pending;
        const implicitDecision = pending?.type === 'fifth-choice'
            || (pending?.type === 'swap' && pending.decider === 'player');
        if (pending && !implicitDecision) return 'not-now';
        if (!isInsideArea(x, y, currentAreaRadius())) return 'outside-area';

        if (implicitDecision) {
            if (pending.type === 'swap') {
                log('交換ボタンを押さずに着手したため「交換しない」として扱います');
                setEvent({ type: 'swap', who: 'player', swapped: false });
            }
            if (GameState.getMoveHistory().length === 4 && !state.fifthMode) state.fifthMode = 'single';
            state.pending = null;
        }
        return null;
    }

    function rejectPlayerMove(errorCode) {
        notify({ error: errorCode });
    }

    function onSwapDecision(swapped) {
        if (!state || state.pending?.type !== 'swap' || state.pending.decider !== 'player') return;
        applySwap(Boolean(swapped), GameState.getNextColor());
    }

    function onFifthChoice(mode) {
        if (!state || state.pending?.type !== 'fifth-choice') return;
        if (mode === 'single') {
            state.fifthMode = 'single';
            state.pending = null;
        } else {
            state.fifthMode = 'offer';
            state.pending = { type: 'offer-input' };
        }
        notify();
    }

    function onSubmitOffers(offers) {
        if (!state || state.pending?.type !== 'offer-input') return;
        const normalized = (offers || []).map(p => ({ x: parseInt(p.x, 10), y: parseInt(p.y, 10) }));
        const error = validateFifthOffers(normalized, GameState.getMoveHistory());
        if (error) {
            notify({ error });
            return;
        }
        state.offers = normalized;
        log(`プレイヤーの5手目提示: ${normalized.map(p => toNotation(p.x, p.y)).join(' ')}`);
        setEvent({ type: 'offer', who: 'player' });
        requestOfferChoice();
    }

    function onChooseOffer(point) {
        if (!state || state.pending?.type !== 'choose-offer' || state.pending.chooser !== 'player') return;
        const x = parseInt(point?.x, 10), y = parseInt(point?.y, 10);
        if (!state.offers.some(p => p.x === x && p.y === y)) {
            notify({ error: 'not-offer' });
            return;
        }
        placeChosenFifth({ x, y }, 'player');
    }

    /** 待ったは開局終了後、かつ 6手目以降の自分の手を戻す場合のみ許可する。 */
    function canPlayerTakeback() {
        if (!state) return true;
        if (!state.openingDone) return false;
        const moves = GameState.getMoveHistory();
        const playerColor = ctx.getGlobalPlayerColor();
        for (let i = moves.length - 1; i >= 0; i--) {
            if (moves[i].color === playerColor) return i >= 5;
        }
        return false;
    }

    /** 対局開始時に呼ぶ。開局の途中から始めるときは、最後の手に対する交換判断から進める。 */
    function beginOpening() {
        if (!state) return;
        const len = GameState.getMoveHistory().length;
        if (len >= 1 && len <= 4) {
            requestSwap(len);
            return;
        }
        beginTurn();
    }

    return {
        start,
        stop,
        isActive,
        isOpeningActive,
        beginTurn,
        beginOpening,
        afterMove,
        getSearchOptions,
        onSearchComplete,
        constrainAiMove,
        validatePlayerMove,
        rejectPlayerMove,
        onSwapDecision,
        onFifthChoice,
        onSubmitOffers,
        onChooseOffer,
        canPlayerTakeback,
        notify
    };
}
