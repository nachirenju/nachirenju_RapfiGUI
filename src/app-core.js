/**
 * バックエンド（WASMエンジン連携・全体状態管理）のメインエントリーポイント。
 * 
 * ユーザーからの操作やフロントエンドからのイベントを受け入れ、エンジンの起動・探索・停止などの全体的なライフサイクルを管理する。
 * 対局中のAI思考処理、一括解析モード、研究モードといった各ユースケースに応じた処理へのルーティングと排他制御を担う。
 * 
 * 主な役割:
 * - IPCを介したUIとの通信およびイベントハンドリング
 * - 現在のゲーム状態（検討・研究・対局など）に応じたエンジン探索（YXNBEST等）の開始・制御
 * - エラーハンドリングおよび例外発生時のリカバリ処理
 */

import { BOARD_SIZE, DEBUG_MODE } from './config/constants.js';
import {
    clearAnalysisTimeout as clearAnalysisSessionTimeout,
    createAnalysisState,
    hasPendingAnalysisResult,
    resolveAnalysisFromBestMove,
    resolveAnalysisFromMove,
    startAnalysisSession,
    stopAnalysisSession as stopAnalysisSessionState
} from './analysis/session.js';
import { createDefaultEngineMove } from './ai/moves.js';
import { isInsideBoard, toNotation, checksFourOnBoard } from './game/board.js';
import { createMoveHistoryKey, getNextColorFromHistory } from './game/moves.js';
import { createGameRecord } from './game/record.js';
import {
    finishGameSession,
    handlePlayerMove as handleGamePlayerMove,
    pauseRunningTimer,
    startGameSession,
    startChallengeGameSession,
    stopAllActiveModesForChallengeSession,
    stopGameTimers as stopGameSessionTimers,
    takebackPlayerMove as takebackGamePlayerMove
} from './game/session.js';
import { sendToRenderer, broadcastLog } from './renderer/events.js';
import { createTrace } from './renderer/debug.js';
import { formatMoveWithNotation as formatMoveWithNotationText } from './renderer/notation.js';
import {
    appendGameRecord,
    deleteGameRecordById,
    findGameRecordById,
    hasStoredGameRecords,
    loadGameRecordsNewestFirst,
    loadQuizList,
    saveQuizList,
    updateGameRecordEvalsById
} from './storage/records.js';
import { createGameConfigCommands, createResearchConfigCommands } from './engine/config.js';
import { getEngineThreadCount as normalizeEngineThreadCount } from './engine/settings.js';
import { parseEngineDownloadStatus, shouldResetDownloadProgress } from './engine/status.js';
import { classifyEngineLine, parseInlineEvalScore, parsePvSearchLine } from './engine/output.js';
import { createTurnTimeCommands } from './engine/time.js';
import { createYXBlockCommand, createYXBoardCommand } from './engine/yxboard.js';
import { createTaraguchiController } from './game/taraguchi-controller.js';
import { resetResearchBuffers } from './research/buffers.js';
import { prepareResearchEngine } from './research/engine-session.js';
import { logResearchBoardForEngine, sendResearchSearchCommand } from './research/search-command.js';
import {
    applyResearchEngineSettings,
    getResearchHashSize,
    getResearchThreadCount,
    getResearchTimeout
} from './research/settings.js';
import { delay } from './utils/async.js';

import * as GameState from './state/game-state.js';
import * as SearchState from './state/search-state.js';
import * as ResearchSessionState from './state/research-session-state.js';
import { createEngineRuntime } from './engine/engine-runtime.js';

// --- デバッグ用可視化ツール ---
const trace = createTrace(DEBUG_MODE);


// ★ 新設: 盤面更新トランザクション

//h10などの棋譜表記→(x,y)
function formatMoveWithNotation(line, includeTime = false) {
    return formatMoveWithNotationText(line, {
        includeTime,
        getTimeInfo: () => {
            if (!rapfiTimer || !rapfiTimer.isRunning) return "";
            const ms = rapfiTimer.getCurrentRemaining();
            return ` [${(ms / 1000).toFixed(1)}s]`;
        }
    });
}


// ---------------------------------------------------------
// 状態変数
// ---------------------------------------------------------


// 探索セッションのライフサイクル管理


let rapfiTimer = null;

let playerTimer = null;
let isRapfiThinking = false;
const IOS_RESEARCH_TIMEOUT_MS = 5000;
const RAPFI_RECOVERY_INTERVAL_MS = 3000;
const RAPFI_SEARCH_START_TIMEOUT_MS = 2000;
let thinkDebugTimer = null;
let thinkDebugState = null;
let thinkSequence = 0;
let lastEngineDownloadPct = -1;
let gameThinkTimeConfig = {
    timeRule: 'normal',
    turnTimePercent: 20,
    turnTimeMarginMs: 500
};


// --- 状態変数に追加 ---

const engineRuntime = createEngineRuntime({
    onLine: (line, gen) => {
        if (engineRuntime.getGeneration() !== gen) return;
        processEngineLine(line);
    },
    onStatus: (status) => logEngineStatus(status),
    onReady: () => {
        sendToRenderer('engine_ready');
        if (gamePendingSearchBoardKey) armGameSearchWatchdog(gamePendingSearchBoardKey);
        if (researchPendingSearchSessionId && researchPendingSearchBoardKey) {
            armResearchWatchdog({
                sessionId: researchPendingSearchSessionId,
                boardKey: researchPendingSearchBoardKey
            });
        }
    },
    onExit: (c) => {
        if (DEBUG_MODE) console.warn(`[Rapfi Recovery] engine exited with code ${c}`);
    },
    onError: (err) => {
        broadcastLog('[ERROR] Engine: ' + err);
    }
});

function sendToEngine(cmd) {
    engineRuntime.send(cmd, {
        debugMode: DEBUG_MODE,
        isAnalyzing: isAnalysisRunning(),
        onCommand: (trimmedCmd) => {
            if (!thinkDebugState) return;
            thinkDebugState.commands.push(trimmedCmd);
            if (/^YXNBEST\b/i.test(trimmedCmd)) {
                thinkDebugState.searchCommandSentAt = performance.now();
            }
        }
    });
}

let gameActionTimer = null;
let gameActionSeq = 0;
let gameSearchSeq = 0;
let activeGameSearchBoardKey = "";
let activeGameSearchSeq = 0;
let activeGameEngineGeneration = -1;
let gameSearchWatchdogTimer = null;
let gameRecoveryTimer = null;
let gameRecoveryAttempts = 0;
let gameRecoveryBoardKey = null;
let gamePendingSearchBoardKey = "";
let rapfiMoveDeliverySeq = 0;
let pendingRapfiMoveDelivery = null;
let rapfiMoveAckTimer = null;
let lastGameActionTime = 0;
let gameOperationChain = Promise.resolve();
let takebackInProgress = false;
let researchOperationChain = Promise.resolve();
let researchWatchdogTimer = null;
let researchRecoveryTimer = null;
let researchRecoveryAttempts = 0;
let researchRecoveryBoardKey = null;
let researchPendingSearchSessionId = 0;
let researchPendingSearchBoardKey = "";

// 詳細設定及び対局状態管理
let isGameRunning = false;
let gameEnded = false;
let aiColorGlobal = 2;
let globalPlayerColor = 1;
let isAiVsAi = false;

let currentMaxMoves = 0;
let currentStrength = 100;
let currentNBest = 3;
let isHumanStyle = false;
let currentBlunderThreshold = -200;
let currentBlunderRate = 0;
let currentMissMateRate = 0;

let lastEngineSettings = null;
let isIntentionalKill = false;
let crashRetryCount = 0;

// 対局探索の目的: 'move'（通常の着手）/ 'offer5'・'choose5'（Taraguchi-10 の5手目提示・選択）
let gameSearchPurpose = 'move';

// Taraguchi-10 開局の進行制御（ルール本体は game/taraguchi*.js）
const taraguchi = createTaraguchiController({
    sendToRenderer,
    broadcastLog,
    getGameRunning: () => isGameRunning,
    getGameEnded: () => gameEnded,
    getAiVsAi: () => isAiVsAi,
    getGlobalPlayerColor: () => globalPlayerColor,
    setGlobalPlayerColor: (value) => { globalPlayerColor = value; },
    getAiColorGlobal: () => aiColorGlobal,
    setAiColorGlobal: (value) => { aiColorGlobal = value; },
    getPlayerTimer: () => playerTimer,
    getRapfiTimer: () => rapfiTimer,
    setRapfiThinking: (value) => { isRapfiThinking = value; },
    playRapfiMove: (x, y) => handleRapfiMove(x, y),
    startEngineSearch: (color) => startGameEngineSearch(color),
    resumeNormalTurn: (nextColor) => resumeNormalTurn(nextColor),
    applyOpeningStone: (x, y, color) => applyOpeningStone(x, y, color)
});

function getEngineThreadCount(requestedThreads) {
    return normalizeEngineThreadCount(requestedThreads, engineRuntime.getSupportsThreads());
}

// Analysis mode state
const analysisState = createAnalysisState();

function isAnalysisRunning() {
    return analysisState.isAnalyzing;
}

function setAnalysisRunning(value) {
    analysisState.isAnalyzing = value;
}

function clearAnalysisTimeout() {
    clearAnalysisSessionTimeout(analysisState);
}

let isResearchMode = false;
let isInitializingEngine = false;
let activeAnalysisMoveHistory = null;

let gameLoopInterval = null;

function invalidateGameSearch() {
    clearGameSearchWatchdog();
    clearGameRecoveryTimer();
    clearPendingRapfiMoveDelivery();
    gamePendingSearchBoardKey = "";
    gameSearchSeq++;
    activeGameSearchBoardKey = "";
    activeGameSearchSeq = 0;
    activeGameEngineGeneration = -1;
    return gameSearchSeq;
}


// Rapfiにコマンドを送る処理


// Rapfi WASM起動完了を待つ (タイムアウト延長)
function logEngineStatus(status) {
    const progress = parseEngineDownloadStatus(status);
    if (progress) {
        if (progress.pct > lastEngineDownloadPct || progress.loaded >= progress.total) {
            lastEngineDownloadPct = progress.pct;
            if (DEBUG_MODE) console.log('[Engine status]', status);
        }
        return;
    }

    if (shouldResetDownloadProgress(status)) lastEngineDownloadPct = -1;
    if (DEBUG_MODE) console.log('[Engine status]', status);
}


// 確実にエンジンを起動し、その「世代」が維持されたまま準備完了したかを保証する


function markThinkEngineOutput(kind, line) {
    if (!thinkDebugState) return;
    if (kind === "pv") thinkDebugState.hasPv = true;
    if (kind === "move") thinkDebugState.hasMove = true;
    thinkDebugState.lastOutputAt = performance.now();
    thinkDebugState.lastLine = line;
}

function clearThinkDebugTimer() {
    if (thinkDebugTimer) {
        clearTimeout(thinkDebugTimer);
        thinkDebugTimer = null;
    }
}

function startThinkDebug(label, boardMoves, nbest, timeLeft) {
    clearThinkDebugTimer();
    thinkSequence += 1;
    thinkDebugState = {
        id: thinkSequence,
        label,
        boardMoves,
        nbest,
        timeLeft,
        commands: [],
        hasPv: false,
        hasMove: false,
        startedAt: performance.now(),
        searchCommandSentAt: null,
        lastOutputAt: null,
        lastLine: null
    };
    if (DEBUG_MODE) console.log(`[Think DEBUG #${thinkDebugState.id}] start label=${label} stones=${boardMoves} nbest=${nbest} timeLeft=${timeLeft}`);
    thinkDebugTimer = setTimeout(() => {
        if (!thinkDebugState || thinkDebugState.id !== thinkSequence) return;
        if (!thinkDebugState.hasPv && !thinkDebugState.hasMove) {
            const elapsed = (performance.now() - thinkDebugState.startedAt).toFixed(0);
            const afterSearch = thinkDebugState.searchCommandSentAt
                ? (performance.now() - thinkDebugState.searchCommandSentAt).toFixed(0)
                : "not-sent";
            if (DEBUG_MODE) console.warn(`[Think DEBUG #${thinkDebugState.id}] no PV/bestmove yet after ${elapsed}ms (after YXNBEST=${afterSearch}ms). lastActivity="${thinkDebugState.lastLine || ""}" commands=${thinkDebugState.commands.join(" | ")}`);
        }
    }, 2000);
}

function finishThinkDebug(reason) {
    if (thinkDebugState) {
        if (DEBUG_MODE) console.log(`[Think DEBUG #${thinkDebugState.id}] finish reason=${reason} hasPv=${thinkDebugState.hasPv} hasMove=${thinkDebugState.hasMove} last="${thinkDebugState.lastLine || ""}"`);
    }
    clearThinkDebugTimer();
    thinkDebugState = null;
}

function collectRapfiRecoveryCauses(mode, expected = {}) {
    const causes = [];
    const currentBoardKey = GameState.getBoardKey();
    const currentGeneration = engineRuntime.getGeneration();

    if (!engineRuntime.getHasProcess()) causes.push('engine-process-missing');
    if (!engineRuntime.getIsReady()) causes.push('engine-not-ready');
    if (engineRuntime.getIsStarting()) causes.push('engine-still-starting');
    if (!engineRuntime.getIsBusy()) causes.push('engine-not-busy');
    if (expected.boardKey !== undefined && expected.boardKey !== currentBoardKey) causes.push('board-key-mismatch');
    if (expected.engineGeneration !== undefined && expected.engineGeneration !== currentGeneration) causes.push('engine-generation-mismatch');

    if (mode === 'game') {
        if (!isGameRunning || gameEnded) causes.push('game-not-running');
        if (!isRapfiThinking) causes.push('rapfi-not-marked-thinking');
        if (gamePendingSearchBoardKey === currentBoardKey && !isActiveGameSearchOutput()) causes.push('current-board-search-not-started');
        if (expected.searchSeq !== undefined && expected.searchSeq !== gameSearchSeq) causes.push('game-search-sequence-mismatch');
        if (activeGameSearchBoardKey !== currentBoardKey) causes.push('active-game-board-mismatch');
    } else if (mode === 'research') {
        if (!isResearchMode) causes.push('research-mode-disabled');
        const sessionId = ResearchSessionState.getActiveResearchSessionId();
        if (researchPendingSearchBoardKey === currentBoardKey && sessionId !== researchPendingSearchSessionId) causes.push('current-board-search-not-started');
        if (expected.sessionId !== undefined && expected.sessionId !== sessionId) causes.push('research-session-mismatch');
        if (ResearchSessionState.getActiveResearchBoardKey() !== currentBoardKey) causes.push('active-research-board-mismatch');
    }

    if (causes.length === 0) causes.push('no-state-mismatch-detected');
    return causes;
}

function logRapfiRecoveryCause(mode, reason, expected = {}) {
    if (!DEBUG_MODE) return;
    const causes = collectRapfiRecoveryCauses(mode, expected);
    console.warn(`[Rapfi Recovery][${mode}] reason=${reason}; causes=${causes.join(', ')}`, {
        expected,
        boardKey: GameState.getBoardKey(),
        engineGeneration: engineRuntime.getGeneration(),
        ready: engineRuntime.getIsReady(),
        starting: engineRuntime.getIsStarting(),
        busy: engineRuntime.getIsBusy(),
        hasProcess: engineRuntime.getHasProcess(),
        gameSearchSeq,
        activeGameSearchSeq,
        activeGameSearchBoardKey,
        activeGameEngineGeneration,
        gamePendingSearchBoardKey,
        researchSessionId: ResearchSessionState.getActiveResearchSessionId(),
        researchBoardKey: ResearchSessionState.getActiveResearchBoardKey(),
        researchEngineGeneration: ResearchSessionState.getActiveResearchEngineGeneration(),
        researchPendingSearchSessionId,
        researchPendingSearchBoardKey,
        lastEngineLine: thinkDebugState?.lastLine || null
    });
}

function clearGameSearchWatchdog() {
    if (gameSearchWatchdogTimer) {
        clearTimeout(gameSearchWatchdogTimer);
        gameSearchWatchdogTimer = null;
    }
}

function clearGameRecoveryTimer() {
    if (gameRecoveryTimer) {
        clearTimeout(gameRecoveryTimer);
        gameRecoveryTimer = null;
    }
}

function resetGameRecoveryState(boardKey = null) {
    clearGameSearchWatchdog();
    clearGameRecoveryTimer();
    clearPendingRapfiMoveDelivery();
    gameRecoveryAttempts = 0;
    gameRecoveryBoardKey = boardKey;
    gamePendingSearchBoardKey = "";
}

function armGameSearchWatchdog(boardKey = GameState.getBoardKey()) {
    clearGameSearchWatchdog();
    clearGameRecoveryTimer();
    if (!isGameRunning || gameEnded || !isRapfiThinking) return;
    gamePendingSearchBoardKey = boardKey;
    gameSearchWatchdogTimer = setTimeout(() => {
        gameSearchWatchdogTimer = null;
        if (!isGameRunning || gameEnded || !isRapfiThinking || GameState.getBoardKey() !== boardKey || gamePendingSearchBoardKey !== boardKey) return;
        if (isActiveGameSearchOutput()) {
            markGameSearchStarted();
            return;
        }
        if (engineRuntime.getIsStarting()) {
            armGameSearchWatchdog(boardKey);
            return;
        }
        scheduleGameRecovery('search-not-started-after-board-update', 0, { boardKey });
    }, RAPFI_SEARCH_START_TIMEOUT_MS);
}

function markGameSearchStarted() {
    clearGameSearchWatchdog();
    clearGameRecoveryTimer();
    gameRecoveryAttempts = 0;
    gameRecoveryBoardKey = GameState.getBoardKey();
    gamePendingSearchBoardKey = "";
}

function scheduleGameRecovery(reason, delayMs = RAPFI_RECOVERY_INTERVAL_MS, expected = {}) {
    if (!isGameRunning || gameEnded || isResearchMode || isAnalysisRunning() || gameRecoveryTimer) return;

    const boardKey = GameState.getBoardKey();
    if (gamePendingSearchBoardKey !== boardKey || isActiveGameSearchOutput()) return;
    if (gameRecoveryBoardKey !== boardKey) {
        gameRecoveryBoardKey = boardKey;
        gameRecoveryAttempts = 0;
    }
    clearGameSearchWatchdog();
    logRapfiRecoveryCause('game', reason, { boardKey, ...expected });

    gameRecoveryTimer = setTimeout(async () => {
        gameRecoveryTimer = null;
        if (!isGameRunning || gameEnded || GameState.getBoardKey() !== boardKey || gamePendingSearchBoardKey !== boardKey || isActiveGameSearchOutput()) return;
        if (engineRuntime.getIsStarting()) {
            armGameSearchWatchdog(boardKey);
            return;
        }
        gameRecoveryAttempts += 1;
        await recoverGameSession(reason, boardKey);
    }, Math.max(0, delayMs));
}

function clearRapfiMoveAckWatchdog() {
    if (rapfiMoveAckTimer) {
        clearTimeout(rapfiMoveAckTimer);
        rapfiMoveAckTimer = null;
    }
}

function clearPendingRapfiMoveDelivery() {
    clearRapfiMoveAckWatchdog();
    pendingRapfiMoveDelivery = null;
}

function armRapfiMoveAckWatchdog() {
    clearRapfiMoveAckWatchdog();
    if (!pendingRapfiMoveDelivery) return;
    const token = pendingRapfiMoveDelivery.token;
    rapfiMoveAckTimer = setTimeout(() => {
        rapfiMoveAckTimer = null;
        if (!pendingRapfiMoveDelivery || pendingRapfiMoveDelivery.token !== token) return;
        resendGameStateToRenderer('renderer-move-ack-timeout');
    }, RAPFI_RECOVERY_INTERVAL_MS);
}

function resendGameStateToRenderer(reason) {
    if (!pendingRapfiMoveDelivery || !isGameRunning || gameEnded) {
        clearPendingRapfiMoveDelivery();
        return;
    }

    logRapfiRecoveryCause('game', reason, {
        boardKey: pendingRapfiMoveDelivery.boardKey,
        moveToken: pendingRapfiMoveDelivery.token
    });
    const token = pendingRapfiMoveDelivery.token;
    sendToRenderer('game_state_sync', {
        token,
        reason,
        moveHistory: GameState.getMoveHistory(),
        boardKey: GameState.getBoardKey(),
        nextColor: GameState.getNextColor(),
        isAiVsAi,
        aiTime: rapfiTimer ? rapfiTimer.getCurrentRemaining() : 0,
        playerTime: playerTimer ? playerTimer.getCurrentRemaining() : 0
    });
    if (pendingRapfiMoveDelivery?.token === token) armRapfiMoveAckWatchdog();
}

function deliverRapfiMoveToRenderer(data) {
    clearPendingRapfiMoveDelivery();
    const token = ++rapfiMoveDeliverySeq;
    pendingRapfiMoveDelivery = {
        token,
        boardKey: GameState.getBoardKey()
    };
    sendToRenderer('move', { ...data, token });
    if (pendingRapfiMoveDelivery?.token === token) armRapfiMoveAckWatchdog();
}

function clearResearchWatchdog() {
    if (researchWatchdogTimer) {
        clearTimeout(researchWatchdogTimer);
        researchWatchdogTimer = null;
    }
}

function clearResearchRecoveryTimer() {
    if (researchRecoveryTimer) {
        clearTimeout(researchRecoveryTimer);
        researchRecoveryTimer = null;
    }
}

function resetResearchRecoveryState(boardKey = null) {
    clearResearchWatchdog();
    clearResearchRecoveryTimer();
    researchRecoveryAttempts = 0;
    researchRecoveryBoardKey = boardKey;
    researchPendingSearchSessionId = 0;
    researchPendingSearchBoardKey = "";
}

function markResearchSearchStarted() {
    clearResearchWatchdog();
    clearResearchRecoveryTimer();
    researchRecoveryAttempts = 0;
    researchRecoveryBoardKey = GameState.getBoardKey();
    researchPendingSearchSessionId = 0;
    researchPendingSearchBoardKey = "";
}

function armResearchWatchdog({ sessionId, boardKey }) {
    clearResearchWatchdog();
    clearResearchRecoveryTimer();
    researchPendingSearchSessionId = sessionId;
    researchPendingSearchBoardKey = boardKey;
    researchWatchdogTimer = setTimeout(() => {
        researchWatchdogTimer = null;
        if (!isCurrentResearchRequest(sessionId, boardKey)) return;
        if (ResearchSessionState.getActiveResearchSessionId() === sessionId
            && ResearchSessionState.getActiveResearchBoardKey() === boardKey) {
            markResearchSearchStarted();
            return;
        }
        if (engineRuntime.getIsStarting()) {
            armResearchWatchdog({ sessionId, boardKey });
            return;
        }
        scheduleResearchRecovery('search-not-started-after-board-update', 0);
    }, RAPFI_SEARCH_START_TIMEOUT_MS);
}

function scheduleResearchRecovery(reason, delayMs = RAPFI_RECOVERY_INTERVAL_MS) {
    if (!isResearchMode || researchRecoveryTimer) return;

    const boardKey = GameState.getBoardKey();
    const sessionId = researchPendingSearchSessionId;
    if (!sessionId || researchPendingSearchBoardKey !== boardKey
        || ResearchSessionState.getActiveResearchSessionId() === sessionId) return;
    if (researchRecoveryBoardKey !== boardKey) {
        researchRecoveryBoardKey = boardKey;
        researchRecoveryAttempts = 0;
    }
    clearResearchWatchdog();
    logRapfiRecoveryCause('research', reason, {
        boardKey,
        sessionId: ResearchSessionState.getActiveResearchSessionId(),
        engineGeneration: ResearchSessionState.getActiveResearchEngineGeneration()
    });

    researchRecoveryTimer = setTimeout(async () => {
        researchRecoveryTimer = null;
        if (!isResearchMode || GameState.getBoardKey() !== boardKey
            || researchPendingSearchSessionId !== sessionId
            || ResearchSessionState.getActiveResearchSessionId() === sessionId) return;
        if (engineRuntime.getIsStarting()) {
            armResearchWatchdog({ sessionId, boardKey });
            return;
        }

        finishThinkDebug(`research-recovery:${reason}`);
        ResearchSessionState.invalidateResearchPosition(boardKey);
        researchRecoveryAttempts += 1;
        engineRuntime.discard(`research-recovery:${reason}:${researchRecoveryAttempts}`);
        await delay(100);
        if (!isResearchMode || GameState.getBoardKey() !== boardKey) return;
        startResearchSession(`recovery:${reason}`);
    }, Math.max(0, delayMs));
}

function broadcastEngineLine(line, lineInfo) {
    if (isAnalysisRunning()) {
        if (lineInfo.isMultiPVLine || lineInfo.isStandardMessage || lineInfo.isError || lineInfo.isBestMove) {
            broadcastLog('[AI Raw] ' + formatMoveWithNotation(line));
        }
        return;
    }

    if (lineInfo.hasPv) {
        broadcastLog('[AI PV] ' + line);
    } else if (!line.startsWith('INFO')) {
        const displayLine = formatMoveWithNotation(line, true);
        broadcastLog('[AI Raw] ' + displayLine);
    }
}



function handleEngineMoveCommand(moveMatch, wasEngineBusy) {
    if (!moveMatch) return;

    markThinkEngineOutput("move", moveMatch[0]);
    const mx = parseInt(moveMatch[1], 10);
    const my = parseInt(moveMatch[2], 10);
    if (hasPendingAnalysisResult(analysisState)) {
        clearAnalysisTimeout();
        resolveAnalysisFromMove(analysisState, mx, my);
        return;
    }

    const acceptedGameMove = !isAnalysisRunning()
        && isRapfiThinking
        && engineRuntime.getIsReady()
        && wasEngineBusy
        && !isResearchMode
        && isActiveGameSearchOutput();
    if (acceptedGameMove) {
        if (gameSearchPurpose !== 'move') {
            const purpose = gameSearchPurpose;
            const candidates = SearchState.getCurrentCandidates().filter(Boolean).map(c => ({ ...c }));
            gameSearchPurpose = 'move';
            finishThinkDebug(`taraguchi-${purpose}`);
            invalidateGameSearch();
            isRapfiThinking = false;
            taraguchi.onSearchComplete(purpose, candidates);
            return;
        }
        let tx = mx;
        let ty = my;
        if (isHumanStyle) {
            const sel = selectHumanLikeMove(SearchState.getCurrentCandidates(), mx, my);
            if (sel) {
                tx = sel.x;
                ty = sel.y;
                SearchState.setCurrentLastEval((aiColorGlobal === 2) ? -sel.score : sel.score);
            }
        } else {
            const sel = selectLowStrengthMove(mx, my);
            if (sel && sel.score !== undefined) {
                SearchState.setCurrentLastEval((aiColorGlobal === 2) ? -sel.score : sel.score);
            }
            tx = sel.x;
            ty = sel.y;
        }
        const constrained = taraguchi.constrainAiMove(tx, ty, SearchState.getCurrentCandidates());
        handleRapfiMove(constrained.x, constrained.y);
    } else if (isGameRunning && !gameEnded && isRapfiThinking && !isResearchMode && !isAnalysisRunning()) {
        scheduleGameRecovery('move-command-rejected', 0, {
            boardKey: activeGameSearchBoardKey,
            searchSeq: activeGameSearchSeq,
            engineGeneration: activeGameEngineGeneration,
            move: `${mx},${my}`,
            wasEngineBusy
        });
    }
}

function resolveAnalysisOnBestMove(lineInfo) {
    if (!lineInfo.isBestMove || !hasPendingAnalysisResult(analysisState)) return false;
    clearAnalysisTimeout();
    resolveAnalysisFromBestMove(analysisState);
    return true;
}

function isActiveGameSearchOutput() {
    return !isResearchMode
        && !isAnalysisRunning()
        && isGameRunning
        && !gameEnded
        && activeGameSearchBoardKey
        && activeGameSearchSeq === gameSearchSeq
        && activeGameEngineGeneration === engineRuntime.getGeneration()
        && activeGameSearchBoardKey === GameState.getBoardKey();
}

function isActiveResearchSearchOutput() {
    const boardKey = ResearchSessionState.getActiveResearchBoardKey();
    const sessionId = ResearchSessionState.getActiveResearchSessionId();
    const engineGeneration = ResearchSessionState.getActiveResearchEngineGeneration();
    return isResearchMode
        && sessionId > 0
        && engineGeneration === engineRuntime.getGeneration()
        && ResearchSessionState.isValidResearchSession(sessionId, boardKey)
        && GameState.getBoardKey() === boardKey;
}

function schedulePendingIOSResearch() {
    if (!engineRuntime.getIsIOS() || engineRuntime.getSupportsThreads() || !isResearchMode || engineRuntime.getIsBusy() || !ResearchSessionState.getPendingIOSResearchReason()) return;
    const reason = ResearchSessionState.getPendingIOSResearchReason();
    ResearchSessionState.setPendingIOSResearchReason("");
    setTimeout(() => {
        if (isResearchMode && !engineRuntime.getIsBusy()) {
            startResearchSession(`ios-pending:${reason}`);
        } else if (isResearchMode && engineRuntime.getIsIOS() && !engineRuntime.getSupportsThreads()) {
            ResearchSessionState.setPendingIOSResearchReason(reason);
        }
    }, 0);
}

function processEngineLine(line) {
    line = line.trim();
    if (!line) return;

    const wasEngineBusy = engineRuntime.getIsBusy();

    // まず行の種類を判定する
    const lineInfo = classifyEngineLine(line);
    const {
        isBestMove,
        isMoveCommand,
        hasPv,
        isSearchOutput,
        isInformational,
        isWarning,
        isFatalLikeError
    } = lineInfo;
    const completedActiveResearchSearch = isResearchMode
        && wasEngineBusy
        && (isBestMove || isMoveCommand)
        && isActiveResearchSearchOutput();
    const activeGameActivity = wasEngineBusy && isActiveGameSearchOutput();
    const activeResearchActivity = wasEngineBusy && isActiveResearchSearchOutput();


    // デバッグ用：WASMから受け取った生データ
    if (DEBUG_MODE) console.log(`[AppCore DEBUG] processEngineLine received: "${line}"`);

    if (isInformational) {
        if (DEBUG_MODE) console.log(`[AppCore DEBUG] Engine informational: ${line}`);
    }
    if (isWarning) {
        broadcastLog('[Warning] ' + line);
    }
    if (isFatalLikeError) {
        broadcastLog('[ERROR] ' + line);
    }

    if (isResearchMode && !engineRuntime.getIsBusy() && isSearchOutput) {
        if (DEBUG_MODE) console.log(`[Research DEBUG] ignored stale engine output: "${line}"`);
        return;
    }

    // PVだけでなく、設定・重み読込・深さ情報なども現行探索の生存通知として扱う。
    if (activeGameActivity || activeResearchActivity) markThinkEngineOutput('activity', line);
    if (activeGameActivity) markGameSearchStarted();
    if (activeResearchActivity) markResearchSearchStarted();

    if (isBestMove || isMoveCommand) {
        
        const becameIdle = engineRuntime.markIdleAfterSearchOutput();
        if (becameIdle) schedulePendingIOSResearch();

    }

    if (isInitializingEngine) return;

    broadcastEngineLine(line, lineInfo);

    if (isAnalysisRunning() || isGameRunning || isResearchMode) {
        const parseHistory = isAnalysisRunning() && activeAnalysisMoveHistory
            ? activeAnalysisMoveHistory
            : GameState.getMoveHistory();
        const parseNextColor = isAnalysisRunning() && activeAnalysisMoveHistory
            ? getNextColorFromHistory(activeAnalysisMoveHistory)
            : GameState.getNextColor();
        const pvData = parsePvSearchLine(line, parseHistory, parseNextColor);
        if (pvData) {
            const researchBoardKey = isResearchMode ? ResearchSessionState.getActiveResearchBoardKey() : "";
            const acceptedResearchOutput = isActiveResearchSearchOutput();
            const acceptedGameOutput = isActiveGameSearchOutput();
            if (pvData.moveCoords) {
                markThinkEngineOutput("pv", line);
                if (isAnalysisRunning() || acceptedGameOutput || acceptedResearchOutput) {
                    SearchState.applySearchStateFromPv(pvData);
                }
                if (acceptedGameOutput) markGameSearchStarted();
                if (pvData.rank === 1 && (acceptedGameOutput || acceptedResearchOutput)) {
                    sendToRenderer('realtime_eval', {
                        score: pvData.score,
                        scoreText: pvData.scoreText,
                        turnColor: parseNextColor,
                        boardKey: acceptedResearchOutput ? researchBoardKey : activeGameSearchBoardKey,
                        mode: acceptedResearchOutput ? 'research' : 'game'
                    });
                }
            } else if (hasPv && !line.startsWith('INFO')) {
                if (DEBUG_MODE) console.log(`[Think DEBUG] non-PV engine status ignored for PV tracking: "${line}"`);
            }
            if (isResearchMode) {
                const boardKey = researchBoardKey;
                const accepted = pvData.moveCoords && acceptedResearchOutput;
                if (accepted) {
                    markResearchSearchStarted();
                    const turnColor = GameState.getNextColor();
                    const blackScore = (turnColor === 2) ? -pvData.score : pvData.score;
                    ResearchSessionState.updateResearchPV(pvData.rank, {
                        rank: pvData.rank, depth: pvData.depth,
                        x: pvData.moveCoords.x, y: pvData.moveCoords.y,
                        score: pvData.score, blackScore: blackScore, rawScore: pvData.score,
                        turnColor: turnColor, scoreView: "side-to-move", pv: pvData.movesStr,
                        boardKey
                    }, (updates) => {
                        for (const data of updates) sendToRenderer('research_update', data);
                    });
                }
            }
            if (isAnalysisRunning()) return;
        }

        if (resolveAnalysisOnBestMove(lineInfo)) return;
    }

    const scoreVal = parseInlineEvalScore(line);
    if (scoreVal !== null && !isNaN(scoreVal) && (isAnalysisRunning() || isActiveGameSearchOutput() || isActiveResearchSearchOutput())) {
        SearchState.setCurrentLastEval(isAnalysisRunning() ? scoreVal : ((aiColorGlobal === 2) ? -scoreVal : scoreVal));
    }

    handleEngineMoveCommand(lineInfo.moveMatch, wasEngineBusy);
    if (completedActiveResearchSearch) {
        clearResearchWatchdog();
        clearResearchRecoveryTimer();
        finishThinkDebug('research-search-complete');
    }
}



// Rapfiの手番管理
function handleRapfiMove(x, y) {
    if (!isGameRunning) return;

    const rapfiColor = GameState.getNextColor();
    const activeTimer = (isAiVsAi && rapfiColor === 1) ? playerTimer : rapfiTimer;
    if (!Number.isInteger(x) || !Number.isInteger(y) || !isInsideBoard(x, y) || GameState.getServerBoard()[y][x] !== 0) {
        scheduleGameRecovery('invalid-or-occupied-engine-move', 0, {
            boardKey: activeGameSearchBoardKey,
            searchSeq: activeGameSearchSeq,
            engineGeneration: activeGameEngineGeneration,
            move: `${x},${y}`
        });
        return;
    }

    if (activeTimer) {
        const hasTimeLeft = activeTimer.stop();
        if (!hasTimeLeft) {
            terminateByTimeout('あなた');
            return;
        }
    }

    if (!GameState.applyMoveTransaction(x, y, rapfiColor)) {
        if (activeTimer && isGameRunning && !gameEnded) activeTimer.start();
        scheduleGameRecovery('move-transaction-rejected', 0, {
            boardKey: activeGameSearchBoardKey,
            searchSeq: activeGameSearchSeq,
            engineGeneration: activeGameEngineGeneration,
            move: `${x},${y}`
        });
        return;
    }
    finishThinkDebug("move-applied");
    invalidateGameSearch();
    isRapfiThinking = false;
    GameState.pushEvalHistory({ move: GameState.getMoveHistory().length, score: SearchState.getCurrentLastEval() || 0 });

    const currentAiTime = rapfiTimer ? rapfiTimer.getCurrentRemaining() : 0;
    const currentPlayerTime = playerTimer ? playerTimer.getCurrentRemaining() : 0;
    const timeStr = ((activeTimer ? activeTimer.getCurrentRemaining() : currentAiTime) / 1000).toFixed(1);

    if (DEBUG_MODE) console.log(`\x1b[32m[MOVE]\x1b[0m ${toNotation(x, y)} (${rapfiColor === 1 ? '黒' : '白'}) \x1b[33m[Time: ${timeStr}s]\x1b[0m`);

    deliverRapfiMoveToRenderer({
        x, y, color: rapfiColor, isAI: true, aiTime: currentAiTime, playerTime: currentPlayerTime
    });

    SearchState.resetSearchState({ resetPv: false });
    if (GameState.checkWin(x, y, rapfiColor)) {
        terminateGame(isAiVsAi ? (rapfiColor === 1 ? '黒番AI' : '白番AI') : 'Rapfi');
    } else if (currentMaxMoves > 0 && GameState.getMoveHistory().length >= currentMaxMoves) {
        terminateGame('Draw');
    } else if (taraguchi.isOpeningActive()) {
        taraguchi.afterMove();
    } else {
        if (isAiVsAi) {
            const nextColor = GameState.getNextColor();
            aiColorGlobal = nextColor;
            if (nextColor === 1) {
                if (rapfiTimer) rapfiTimer.stop();
                if (playerTimer) playerTimer.start();
            } else {
                if (playerTimer) playerTimer.stop();
                if (rapfiTimer) rapfiTimer.start();
            }
            isRapfiThinking = true;
            armGameSearchWatchdog(GameState.getBoardKey());
            syncAndThink(nextColor);
        } else if (playerTimer) {
            playerTimer.start();
        }
    }
}

// バグで落ちた時に復帰させる関数
async function recoverGameSession(reason = 'unknown', expectedBoardKey = GameState.getBoardKey()) {
    if (!isGameRunning || gameEnded || isResearchMode || isAnalysisRunning()) return false;
    if (GameState.getBoardKey() !== expectedBoardKey) return false;

    clearGameSearchWatchdog();
    finishThinkDebug(`game-recovery:${reason}`);
    invalidateGameSearch();
    gamePendingSearchBoardKey = expectedBoardKey;
    armGameSearchWatchdog(expectedBoardKey);
    engineRuntime.discard(`game-recovery:${reason}:${gameRecoveryAttempts}`);
    await delay(100);
    if (!isGameRunning || gameEnded || GameState.getBoardKey() !== expectedBoardKey) return false;

    const ready = await engineRuntime.ensureReady();
    if (!ready || !isGameRunning || gameEnded || GameState.getBoardKey() !== expectedBoardKey) {
        logRapfiRecoveryCause('game', `${reason}:engine-ready-failed`, { boardKey: expectedBoardKey });
        return false;
    }

    sendEngineConfig();
    sendToEngine(`START ${BOARD_SIZE}`);
    await delay(50);
    if (!isGameRunning || gameEnded || GameState.getBoardKey() !== expectedBoardKey) return false;

    if (!isRapfiThinking) {
        if (DEBUG_MODE) console.log(`[Rapfi Recovery][game] restored idle engine after ${reason}`);
        resetGameRecoveryState(expectedBoardKey);
        return true;
    }

    if (DEBUG_MODE) console.log(`[Rapfi Recovery][game] restarting search after ${reason}`);
    return await syncAndThink(aiColorGlobal);
}

function sendEngineConfig() {
    const es = lastEngineSettings || {};
    createGameConfigCommands(es, getEngineThreadCount(es.threads)).forEach(cmd => sendToEngine(cmd));
}

async function initializeGameSession() {
    // 前の探索が残ったまま設定を送ると、エンジンがコマンドを読み違えて次の探索が始まらないことがある
    if (engineRuntime.getIsBusy()) {
        const idle = await engineRuntime.ensureIdle();
        if (!idle) {
            engineRuntime.discard('game-start:stop-timeout');
            await delay(100);
            await engineRuntime.ensureReady();
        }
    }
    sendEngineConfig();
    sendToEngine(`START ${BOARD_SIZE}`);
    
    isInitializingEngine = true;
    if (DEBUG_MODE) console.log("[AppCore DEBUG] Triggering dummy search for engine initialization...");
    engineRuntime.setBusy(true);
    sendToEngine('YXBLOCKRESET');
    sendToEngine(`INFO TIME_LEFT 1`);
    sendToEngine(`INFO TIMEOUT_TURN 1`);
    sendToEngine('YXBOARD\nDONE');
    sendToEngine('YXNBEST 1');
    
    let waitTime = 0;
    while (engineRuntime.getIsBusy() && waitTime < 15000) {
        await delay(100);
        waitTime += 100;
    }
    isInitializingEngine = false;
    if (DEBUG_MODE) console.log(`[AppCore DEBUG] Engine initialization finished after ${waitTime}ms.`);
}

async function initializeResearchSession(isCurrent = () => true) {
    if (!isCurrent()) return false;
    const es = lastEngineSettings || {};
    createResearchConfigCommands(es, {
        threadCount: getEngineThreadCount(getResearchThreadCount(es.threads)),
        hashSize: getResearchHashSize(es.hashSize)
    }).forEach(cmd => sendToEngine(cmd));
    sendToEngine(`START ${BOARD_SIZE}`);
    sendToEngine('YXBLOCKRESET');
    await delay(300);
    return isCurrent();
}

// 対局用のエンジン探索を開始する（Taraguchi-10 開局中は探索オプションが自動で付く）
function startGameEngineSearch(color) {
    isRapfiThinking = true;
    armGameSearchWatchdog(GameState.getBoardKey());
    void syncAndThink(color);
}

// Taraguchi-10 開局終了後、通常の手番進行に戻す
function resumeNormalTurn(nextColor) {
    if (!isGameRunning || gameEnded) return;
    const aiToMove = isAiVsAi || nextColor === aiColorGlobal;
    const useRapfiTimer = isAiVsAi ? nextColor === 2 : aiToMove;
    const activeTimer = useRapfiTimer ? rapfiTimer : playerTimer;
    const idleTimer = useRapfiTimer ? playerTimer : rapfiTimer;
    if (idleTimer && idleTimer.isRunning) idleTimer.stop();
    if (activeTimer && !activeTimer.isRunning) activeTimer.start();

    if (!aiToMove) {
        isRapfiThinking = false;
        return;
    }
    if (isAiVsAi) aiColorGlobal = nextColor;
    startGameEngineSearch(aiColorGlobal);
}

// Taraguchi-10 の5手目（提示から選ばれた手）を盤上に置く
function applyOpeningStone(x, y, color) {
    if (!GameState.applyMoveTransaction(x, y, color)) return false;
    GameState.pushEvalHistory({ move: GameState.getMoveHistory().length, score: 0 });
    return true;
}

async function syncAndThink(aiColor, options) {
    if (!engineRuntime.getIsReady()) {
        return false;
    }
    if (!rapfiTimer) {
        logRapfiRecoveryCause('game', 'search-start-missing-rapfi-timer');
        return false;
    }
    const activeTimer = (isAiVsAi && aiColorGlobal === 1) ? playerTimer : rapfiTimer;
    if (!activeTimer) {
        logRapfiRecoveryCause('game', 'search-start-missing-active-timer');
        return false;
    }

    const searchSeq = ++gameSearchSeq;
    const searchMoves = GameState.getMoveHistory().map(move => ({ ...move }));
    const searchBoardKey = createMoveHistoryKey(searchMoves);
    if (gameRecoveryBoardKey !== searchBoardKey) resetGameRecoveryState(searchBoardKey);
    let engineGeneration = engineRuntime.getGeneration();
    activeGameSearchBoardKey = "";
    activeGameSearchSeq = 0;
    activeGameEngineGeneration = -1;

    const isCurrentSearch = () => gameSearchSeq === searchSeq
        && isGameRunning
        && !gameEnded
        && !isResearchMode
        && !isAnalysisRunning()
        && searchBoardKey === GameState.getBoardKey();

    const idleSuccess = await engineRuntime.ensureIdle();
    if (!isCurrentSearch()) return false;

    if (!idleSuccess || engineRuntime.getGeneration() !== engineGeneration) {
        const resetReason = idleSuccess ? 'generation-changed' : 'stop-timeout';
        engineRuntime.discard(`game-search:${searchSeq}:${resetReason}`);
        await delay(100);
        if (!isCurrentSearch()) return false;

        const ready = await engineRuntime.ensureReady();
        if (!ready || !isCurrentSearch()) {
            return false;
        }

        await initializeGameSession();
        if (!isCurrentSearch()) return false;
        engineGeneration = engineRuntime.getGeneration();
    }

    SearchState.resetSearchState();
    activeGameSearchBoardKey = searchBoardKey;
    activeGameSearchSeq = searchSeq;
    activeGameEngineGeneration = engineGeneration;

    const timeLeft = Math.floor(activeTimer.getCurrentRemaining());
    const configuredMarginMs = Number(gameThinkTimeConfig.turnTimeMarginMs);
    const configuredPercent = Number(gameThinkTimeConfig.turnTimePercent);
    const marginMs = Math.max(0, Number.isFinite(configuredMarginMs) ? configuredMarginMs : 500);
    const percent = Math.min(100, Math.max(1, Number.isFinite(configuredPercent) ? configuredPercent : 20));
    // Taraguchi-10 開局中は着手範囲・5手目提示などの探索条件が付く
    const searchOptions = options ?? taraguchi.getSearchOptions();
    const searchNBest = searchOptions?.nbest ?? currentNBest;
    gameSearchPurpose = searchOptions?.purpose || 'move';

    // 一手N秒でも、同じ手番の中で時計が進んでいれば（交換判断・5手目の2段階探索など）残り時間を基準にする
    const timeShare = Math.min(1, Math.max(0.1, Number(searchOptions?.timeShare) || 1));
    const baseTurnMs = gameThinkTimeConfig.timeRule === 'perMove'
        ? Math.min(activeTimer.initialMs, timeLeft) - marginMs
        : (timeLeft * percent / 100) - marginMs;
    const timeoutTurn = Math.max(1, Math.floor(baseTurnMs * timeShare));

    startThinkDebug("game", searchMoves.length, searchNBest, timeLeft);

    // Config and START are now sent only once per game initialization

    createTurnTimeCommands({
        timeLeft: gameThinkTimeConfig.timeRule === 'perMove' ? 0 : timeLeft,
        timeoutTurn,
        increment: activeTimer.incrementMs
    }).forEach(cmd => sendToEngine(cmd));

    sendToEngine(createYXBoardCommand(searchMoves));
    sendToEngine('YXBLOCKRESET');
    if (searchOptions?.blocks?.length) {
        sendToEngine(createYXBlockCommand(searchOptions.blocks));
    }
    engineRuntime.setBusy(true);
    sendToEngine(`YXNBEST ${searchNBest}`);
    markGameSearchStarted();
    if (gameSearchPurpose !== 'move') {
        // 複数候補の探索は指定時間を超えやすいので、時間切れ前に打ち切る
        const stopAfterMs = Math.max(50, Math.min(timeoutTurn + OPENING_SEARCH_OVERRUN_MS, timeLeft - marginMs - OPENING_SEARCH_RESULT_GRACE_MS));
        armOpeningSearchStop(searchSeq, stopAfterMs);
    }
    return true;
}

let openingSearchStopTimer = null;
// 複数候補の探索は指定時間を1秒前後超えることがあるので、打ち切りと結果待ちに余裕を持たせる
const OPENING_SEARCH_OVERRUN_MS = 1000;
const OPENING_SEARCH_RESULT_GRACE_MS = 1500;

function armOpeningSearchStop(searchSeq, delayMs) {
    if (openingSearchStopTimer) clearTimeout(openingSearchStopTimer);
    openingSearchStopTimer = setTimeout(() => {
        openingSearchStopTimer = null;
        if (gameSearchSeq !== searchSeq || !isRapfiThinking || !isActiveGameSearchOutput()) return;
        broadcastLog('[Taraguchi-10] 探索時間の上限に達したため打ち切ります');
        sendToEngine('YXSTOP');
        // それでも結果が返らなければ、ここまでに出た候補で先へ進める（時間切れ負けを防ぐ）
        openingSearchStopTimer = setTimeout(() => {
            openingSearchStopTimer = null;
            if (gameSearchSeq !== searchSeq || !isRapfiThinking || gameSearchPurpose === 'move') return;
            const purpose = gameSearchPurpose;
            const candidates = SearchState.getCurrentCandidates().filter(Boolean).map(c => ({ ...c }));
            broadcastLog(`[Taraguchi-10] 探索結果が返らないため、得られた候補${candidates.length}手で進めます`);
            gameSearchPurpose = 'move';
            finishThinkDebug(`taraguchi-${purpose}-forced`);
            invalidateGameSearch();
            isRapfiThinking = false;
            taraguchi.onSearchComplete(purpose, candidates);
        }, OPENING_SEARCH_RESULT_GRACE_MS);
    }, delayMs);
}

// 研究モード開始用関数


function isCurrentResearchRequest(sessionId, boardKey) {
    return isResearchMode
        && ResearchSessionState.isValidResearchSession(sessionId, boardKey)
        && GameState.getBoardKey() === boardKey;
}

function startResearchSession(reason = "manual") {
    if (!isResearchMode) return Promise.resolve(false);

    const moves = GameState.getMoveHistory().map(move => ({ ...move }));
    const boardKey = createMoveHistoryKey(moves);
    if (!String(reason).startsWith('recovery:')) {
        resetResearchRecoveryState(boardKey);
    } else {
        clearResearchWatchdog();
    }
    const sessionId = ResearchSessionState.startNewResearchSession(boardKey);
    armResearchWatchdog({ sessionId, boardKey });
    const request = { sessionId, boardKey, moves, reason, nbest: currentNBest || 5 };

    researchOperationChain = researchOperationChain
        .catch((error) => {
            console.error('[Research] Previous operation failed:', error);
        })
        .then(() => runResearchSession(request));
    return researchOperationChain;
}

async function runResearchSession({ sessionId, boardKey, moves, reason, nbest }) {
    const isCurrent = () => isCurrentResearchRequest(sessionId, boardKey);
    if (!isCurrent()) return false;

    if (engineRuntime.getIsStarting()) {
        await delay(50);
        if (!isCurrent()) return false;
    }

    resetResearchBuffers();
    finishThinkDebug("research-restart");

    const ready = await engineRuntime.ensureReady();
    if (!ready) {
        if (DEBUG_MODE) console.error(`[Research DEBUG #${sessionId}] engine ready timeout or generation mismatch`);
        return false;
    }
    if (!isCurrent()) {
        if (DEBUG_MODE) console.log(`[Research DEBUG #${sessionId}] stale session skipped`);
        return false;
    }

    if (!engineRuntime.getSupportsThreads() && engineRuntime.getIsIOS() && engineRuntime.getIsBusy()) {
        ResearchSessionState.setPendingIOSResearchReason(reason);
        if (DEBUG_MODE) console.log(`[Research DEBUG #${sessionId}] iOS single-thread engine is busy; queued latest research position until current search finishes.`);
        return false;
    }

    const prepared = await prepareResearchEngine({
        engineRuntime,
        sendToEngine,
        initializeResearchSession,
        delay,
        sessionId,
        reason,
        isCurrent
    });
    if (!prepared) {
        return false;
    }
    if (!isCurrent()) {
        if (DEBUG_MODE) console.log(`[Research DEBUG #${sessionId}] stale prepared session skipped`);
        return false;
    }
    const engineGeneration = engineRuntime.getGeneration();
    ResearchSessionState.setActiveResearchSession(sessionId, boardKey, engineGeneration);

    const researchTimeout = getResearchTimeout({
        supportsThreads: engineRuntime.getSupportsThreads(),
        isIOS: engineRuntime.getIsIOS(),
        iosTimeoutMs: IOS_RESEARCH_TIMEOUT_MS
    });

    logResearchBoardForEngine({
        sessionId,
        reason,
        moves,
        toNotation
    });
    startThinkDebug(`research:${reason}`, moves.length, nbest, researchTimeout);

    sendResearchSearchCommand({
        moves,
        nbest,
        researchTimeout,
        sendToEngine,
        engineRuntime
    });
    markResearchSearchStarted();
    return true;
}

// 棋譜解析の処理(一手分の解析、全ての手が終わるまで繰り返す)
function saveGameRecord(winner) {
    try {
        const record = createGameRecord({
            winner,
            isAiVsAi,
            aiColor: aiColorGlobal,
            moveHistory: GameState.getMoveHistory(),
            evalHistory: GameState.getEvalHistory()
        });
        appendGameRecord(record);
    } catch (e) { console.error("保存エラー:", e); }
}

function updateGameRecordEvals(targetRecordId, newEvals) {
    try {
        return updateGameRecordEvalsById(targetRecordId, newEvals);
    } catch(e) { return false; }
}

function stopGameTimers() {
    stopGameSessionTimers(createGameSessionContext());
}

function stopGameLoop() {
    if (gameLoopInterval) {
        clearInterval(gameLoopInterval);
        gameLoopInterval = null;
    }
}

function sendHistoryList() {
    sendToRenderer('history_list', loadGameRecordsNewestFirst());
}

function applyResearchSettings(nbest, threads, hashSize) {
    if (nbest) currentNBest = nbest;
    applyResearchEngineSettings({ threads, hashSize });
}


function scheduleResearchAction(reason, debounceDelay, staleLog = "") {
    ResearchSessionState.scheduleResearchAction(debounceDelay, () => {
        if (!isResearchMode) {
            if (staleLog) console.log(staleLog);
            return;
        }
        startResearchSession(reason);
    });
}

function stopResearchStateTracking() {
    engineRuntime.cancelIdleWait();
    resetResearchRecoveryState();
    ResearchSessionState.stopResearchSession();
}


function stopResearchModeSession() {
    if (DEBUG_MODE) console.log("\x1b[36m[SYSTEM] 研究モード終了\x1b[0m");
    stopResearchStateTracking();
    sendToEngine("YXSTOP");
    engineRuntime.setBusy(false);
}


function finishGameAfterPlayerMoveIfNeeded(x, y, color) {
    if (isGameRunning && !gameEnded && GameState.checkWin(x, y, color)) {
        if (playerTimer) playerTimer.stop();
        terminateGame('あなた');
        return true;
    }
    if (isGameRunning && !gameEnded && currentMaxMoves > 0 && GameState.getMoveHistory().length >= currentMaxMoves) {
        if (playerTimer) playerTimer.stop();
        terminateGame('Draw');
        return true;
    }
    return false;
}

function createGameSessionContext() {
    return {
        engineRuntime,
        sendToEngine,
        sendToRenderer,
        broadcastLog,
        playRapfiMove: handleRapfiMove,
        initializeGameSession,
        syncAndThink,
        armGameSearchStartWatchdog: armGameSearchWatchdog,
        scheduleGameRecovery,
        terminateGame,
        terminateByTimeout,
        finishGameAfterPlayerMoveIfNeeded,
        invalidateGameSearch,
        resetGameRecoveryState,
        getGameSearchSeq: () => gameSearchSeq,
        clearGameActionTimer,
        bumpGameActionSeq: () => { gameActionSeq++; },
        stopAnalysisSession,
        getPlayerTimer: () => playerTimer,
        setPlayerTimer: (timer) => { playerTimer = timer; },
        getRapfiTimer: () => rapfiTimer,
        setRapfiTimer: (timer) => { rapfiTimer = timer; },
        getGameRunning: () => isGameRunning,
        setGameRunning: (value) => { isGameRunning = value; },
        getGameEnded: () => gameEnded,
        setGameEnded: (value) => { gameEnded = value; },
        getAiColorGlobal: () => aiColorGlobal,
        setAiColorGlobal: (value) => { aiColorGlobal = value; },
        getGlobalPlayerColor: () => globalPlayerColor,
        setGlobalPlayerColor: (value) => { globalPlayerColor = value; },
        getAiVsAi: () => isAiVsAi,
        setAiVsAi: (value) => { isAiVsAi = value; },
        setCurrentMaxMoves: (value) => { currentMaxMoves = value; },
        setCurrentNBest: (value) => { currentNBest = value; },
        setHumanStyle: (value) => { isHumanStyle = value; },
        setCurrentBlunderThreshold: (value) => { currentBlunderThreshold = value; },
        setCurrentBlunderRate: (value) => { currentBlunderRate = value; },
        setCurrentMissMateRate: (value) => { currentMissMateRate = value; },
        getRapfiThinking: () => isRapfiThinking,
        setRapfiThinking: (value) => { isRapfiThinking = value; },
        setLastEngineSettings: (value) => { lastEngineSettings = value; },
        setIntentionalKill: (value) => { isIntentionalKill = value; },
        setCrashRetryCount: (value) => { crashRetryCount = value; },
        getAnalyzing: () => isAnalysisRunning(),
        setAnalyzing: setAnalysisRunning,
        setResearchMode: (value) => { isResearchMode = value; },
        stopResearchSession: stopResearchStateTracking,
        taraguchi
    };
}

function createAnalysisContext() {
    return {
        trace,
        engineRuntime,
        sendToEngine,
        sendToRenderer,
        finishThinkDebug,
        delay,
        setResearchMode: (value) => { isResearchMode = value; },
        stopResearchSession: stopResearchStateTracking,
        setGameRunning: (value) => { isGameRunning = value; },
        setAnalyzing: setAnalysisRunning,
        setAnalysisSearchContext: (moves) => {
            activeAnalysisMoveHistory = Array.isArray(moves) ? moves.map(move => ({ ...move })) : null;
        },
        clearAnalysisSearchContext: () => {
            activeAnalysisMoveHistory = null;
        }
    };
}

function clearGameActionTimer() {
    if (gameActionTimer) {
        clearTimeout(gameActionTimer);
        gameActionTimer = null;
    }
}

function scheduleGameAction(callback, debounceDelay) {
    const currentSeq = ++gameActionSeq;
    clearGameActionTimer();

    gameActionTimer = setTimeout(async () => {
        if (!isGameRunning || gameEnded || gameActionSeq !== currentSeq) return;
        lastGameActionTime = performance.now();
        await callback(currentSeq);
    }, debounceDelay);
}

function stopAnalysisSession({ stopEngine = false } = {}) {
    stopAnalysisSessionState(analysisState, createAnalysisContext(), { stopEngine });
}

function terminateGame(winnerName) {
    taraguchi.stop();
    invalidateGameSearch();
    stopGameTimers();
    stopGameLoop();
    const isDraw = winnerName === 'Draw';
    console.log(`\x1b[31m[GAME OVER]\x1b[0m ${isDraw ? '引き分け' : '勝者: ' + winnerName}`);
    isIntentionalKill = false; isGameRunning = false; gameEnded = true; isRapfiThinking = false;
    saveGameRecord(winnerName);
    const isManual = winnerName === 'ManualEnd';
    sendToRenderer('game_over', { reason: isDraw ? 'draw' : (isManual ? 'manual' : 'win'), winner: winnerName });
    sendToRenderer('show_graph', GameState.getEvalHistory());
    sendToRenderer('analysis_mode_started');
    try { sendHistoryList(); } catch(e) {}
}

function terminateByTimeout(winnerName) {
    taraguchi.stop();
    invalidateGameSearch();
    stopGameTimers();

    if (!isGameRunning) return;
    stopGameLoop();
    console.log(`\x1b[31m[TIMEOUT]\x1b[0m 勝者: ${winnerName}`);
    isIntentionalKill = false; isGameRunning = false; gameEnded = true; isRapfiThinking = false;
    saveGameRecord(winnerName);
    sendToRenderer('game_over', { reason: 'timeout', winner: winnerName });
    sendToRenderer('show_graph', GameState.getEvalHistory());
    sendToRenderer('analysis_mode_started');
    try { sendHistoryList(); } catch(e) {}
}

const cleanup = () => {
    engineRuntime.discard("terminate");
};

// ---------------------------------------------------------
// IPC 通信 (htmlから送られてきたものを受信する一連の処理)
// ---------------------------------------------------------

window.backendAPI_request_history = function() {
    try {
        if (hasStoredGameRecords()) {
            sendHistoryList();
        }
    } catch(e) { console.error(e); }
};

// 特に研究モード時で候補手数を変更したとき即反映させたくて追記した
window.backendAPI_update_engine_setting = function(data) {
    if (data.name === 'MultiPV') {
        currentNBest = data.value;
    }

    if (isResearchMode) {
        startResearchSession(`setting:${data.name || "unknown"}`);
    }
};

window.backendAPI_load_game_record = function(recordId) {
    try {
        if (isAnalysisRunning()) {
            stopAnalysisSession({ stopEngine: true });
        }
        if (isResearchMode) {
            isResearchMode = false;
            stopResearchModeSession();
        }
        const target = findGameRecordById(recordId);
        if (target) {
            console.log(`Loading record: ${target.title}`);
            sendToRenderer('load_record_data', { id: target.id, moves: target.moves, evals: target.evals || [] });
        } else {
            console.warn(`Record not found for ID: ${recordId}`);
        }
    } catch (e) { console.error(e); }
};

window.backendAPI_delete_game_record = function(recordId) {
    try {
        const newJson = deleteGameRecordById(recordId);
        sendToRenderer('history_list', newJson.reverse());
    } catch (e) { console.error(e); }
};

window.backendAPI_analyze_game = function(data) {
    startAnalysisSession(analysisState, createAnalysisContext(), data);
};

window.backendAPI_save_analysis_result = function(data) {
    if (data.recordId) {
        updateGameRecordEvals(data.recordId, data.evals);
        try { sendHistoryList(); } catch(e) {}
    }
};

window.backendAPI_save_quiz_list = function(quizList) {
    try { saveQuizList(quizList); } catch(e) {}
};

window.backendAPI_request_quiz_list = function() {
    try {
        const quizData = loadQuizList();
        if (quizData) { sendToRenderer('quiz_list_data', quizData); }
    } catch (e) { console.error(e); }
};

window.backendAPI_start_game = function(data) {
    const requestedPercent = Number(data.turnTimePercent ?? data.engineSettings?.turnTimePercent);
    const requestedMarginMs = Number(data.turnTimeMarginMs ?? data.engineSettings?.turnTimeMarginMs);
    gameThinkTimeConfig = {
        timeRule: data.timeRule === 'perMove' ? 'perMove' : 'normal',
        turnTimePercent: Math.min(100, Math.max(1, Number.isFinite(requestedPercent) ? requestedPercent : 20)),
        turnTimeMarginMs: Math.max(0, Number.isFinite(requestedMarginMs) ? requestedMarginMs : 500)
    };
    startGameSession(createGameSessionContext(), data);
};

window.backendAPI_research_sync = async function(history, nbest, threads, hashSize) {
    if (!isResearchMode) return;

    engineRuntime.cancelIdleWait();
    applyResearchSettings(nbest, threads, hashSize);
    const normalizedMoves = GameState.applyMoveHistory(history, "research_sync");
    clearResearchWatchdog();
    clearResearchRecoveryTimer();
    ResearchSessionState.invalidateResearchPosition(createMoveHistoryKey(normalizedMoves));

    if (DEBUG_MODE) {
        console.log(`[Research] 盤面同期 (${history.length}手)。プロセスを維持して再解析します。`);
    }

    startResearchSession("sync");
};

window.backendAPI_research_invalidate = function(boardKey) {
    if (!isResearchMode) return;
    engineRuntime.cancelIdleWait();
    clearResearchWatchdog();
    clearResearchRecoveryTimer();
    ResearchSessionState.invalidateResearchPosition(typeof boardKey === 'string' ? boardKey : "");
    finishThinkDebug("research-position-invalidated");
};

// プレイヤー着手処理
// --- 【修正③】async 関数に変更 ---
window.backendAPI_player_move = async function(move) {
    await enqueueGameOperation(() => handleGamePlayerMove(createGameSessionContext(), move));
};

window.backendAPI_ack_rapfi_move = function(data) {
    if (!pendingRapfiMoveDelivery || data?.token !== pendingRapfiMoveDelivery.token) {
        if (DEBUG_MODE) {
            console.warn('[Rapfi recovery][game] Ignored stale renderer move ACK.', {
                receivedToken: data?.token,
                pendingToken: pendingRapfiMoveDelivery?.token ?? null
            });
        }
        return;
    }

    const expected = pendingRapfiMoveDelivery;
    if (data?.applied === true && data?.boardKey === expected.boardKey) {
        clearPendingRapfiMoveDelivery();
        return;
    }

    logRapfiRecoveryCause('game', `renderer-move-ack-rejected:${data?.reason || 'board-mismatch'}`, {
        boardKey: expected.boardKey,
        moveToken: expected.token,
        rendererBoardKey: data?.boardKey ?? null
    });
    armRapfiMoveAckWatchdog();
};


async function takebackPlayerMove(reason = "player takeback") {
    if (takebackInProgress) return false;
    if (!taraguchi.canPlayerTakeback()) return false;
    takebackInProgress = true;
    try {
        return await takebackGamePlayerMove(createGameSessionContext(), reason);
    } finally {
        takebackInProgress = false;
    }
}

function enqueueGameOperation(operation) {
    gameOperationChain = gameOperationChain
        .catch(() => {})
        .then(operation);
    return gameOperationChain;
}


window.backendAPI_undo_move = function() {
    if (isGameRunning && !gameEnded && !isAiVsAi) {
        enqueueGameOperation(async () => {
            const ok = await takebackPlayerMove("game undo");
            if (!ok) sendToRenderer('undo_result', { moveHistory: GameState.getMoveHistory(), takeback: false });
        });
        return;
    }

    if (GameState.getMoveHistory().length === 0) return;
    if (isGameRunning && !gameEnded && taraguchi.isActive()) return;

    // UIの即時反映
    GameState.popLastMove();
    GameState.rebuildBoardFromHistory(); // popした後の履歴から正しい盤面を完全再構築
    GameState.popEvalHistory();
    sendToRenderer('undo_result', { moveHistory: GameState.getMoveHistory() });

    if (!isGameRunning || gameEnded) return;

    // シーケンス管理と Adaptive Debounce
    const now = performance.now();
    const debounceDelay = (now - lastGameActionTime > 500) ? 30 : 150;

    scheduleGameAction(async (currentSeq) => {
        if (engineRuntime.getIsStarting()) {
            await delay(20);
        }

        const nextColor = GameState.getNextColor();
        const isAiTurn = (nextColor === aiColorGlobal);
        isRapfiThinking = false;

        if (!isAiTurn && !isAiVsAi) {
            // プレイヤー手番への復帰
            if (rapfiTimer) rapfiTimer.stop();
            if (playerTimer) {
                playerTimer.stop();
                playerTimer.start();
            }
            if (DEBUG_MODE) console.log(`[Game DEBUG] Undo to player turn.`);
            return;
        }

        if (DEBUG_MODE) console.log(`[Game DEBUG] Undo to AI turn. Restarting engine...`);
        
        // --- カプセル化された起動と二重ガード ---
        const ready = await engineRuntime.ensureReady();
        if (!ready) return; // タイムアウト、または別操作で世代が進んだ場合は安全に中断

        // 念のための UIシーケンス最終確認
        if (gameActionSeq !== currentSeq) return;

        // 思考の明示的な再開
        isRapfiThinking = true;
        if (playerTimer) playerTimer.stop();
        if (rapfiTimer) {
            rapfiTimer.stop();
            rapfiTimer.start();
        }

        syncAndThink(aiColorGlobal);
    }, debounceDelay);
};

window.backendAPI_takeback_move = async function() {
    await enqueueGameOperation(async () => {
        const ok = await takebackPlayerMove("player takeback");
        if (!ok) sendToRenderer('undo_result', { moveHistory: GameState.getMoveHistory(), takeback: false });
    });
};

window.backendAPI_start_challenge_game = async function(data) {
    await startChallengeGameSession(createGameSessionContext(), data);
};

window.backendAPI_stop_all_active_modes_for_challenge = async function() {
    await stopAllActiveModesForChallengeSession(createGameSessionContext());
};

window.backendAPI_finish_game = function() {
    finishGameSession(createGameSessionContext());
};

// --- Taraguchi-10 開局でのプレイヤー操作 ---
window.backendAPI_taraguchi_swap_decision = function(swapped) {
    enqueueGameOperation(() => taraguchi.onSwapDecision(swapped));
};

window.backendAPI_taraguchi_fifth_choice = function(mode) {
    enqueueGameOperation(() => taraguchi.onFifthChoice(mode));
};

window.backendAPI_taraguchi_submit_offers = function(offers) {
    enqueueGameOperation(() => taraguchi.onSubmitOffers(offers));
};

window.backendAPI_taraguchi_choose_offer = function(point) {
    enqueueGameOperation(() => taraguchi.onChooseOffer(point));
};

// 研究モード切り替え
window.backendAPI_toggle_research = function(enabled, nbest, threads, hashSize) {
    taraguchi.stop();
    invalidateGameSearch();
    isResearchMode = enabled;
    isGameRunning = false;
    isRapfiThinking = false;
    stopResearchStateTracking();

    if (isAnalysisRunning()) {
        stopAnalysisSession({ stopEngine: true });
    }

    if (isResearchMode) {
        applyResearchSettings(nbest, threads, hashSize);
        if (DEBUG_MODE) console.log(`\x1b[36m[SYSTEM] 研究モード開始 (MultiPV: ${currentNBest})\x1b[0m`);
    } else {
        stopResearchModeSession();
    }
};

// 研究モード中の着手（盤面更新）
window.backendAPI_research_click = function(move) {
    if (!isResearchMode) return;

    const x = parseInt(move.x);
    const y = parseInt(move.y);
    if (!Number.isInteger(x) || !Number.isInteger(y) || !isInsideBoard(x, y)) {
        if (DEBUG_MODE) console.warn(`[Research DEBUG] click ignored invalid coordinate: ${JSON.stringify(move)}`);
        broadcastLog(`[DEBUG] Research click ignored invalid coordinate: ${JSON.stringify(move)}`);
        return;
    }

    if (GameState.getServerBoard()[y][x] === 0) {
        const color = GameState.getNextColor();
        if (!GameState.applyMoveTransaction(x, y, color)) {
            return;
        }
        engineRuntime.cancelIdleWait();
        clearResearchWatchdog();
        clearResearchRecoveryTimer();
        ResearchSessionState.invalidateResearchPosition(GameState.getBoardKey());
        
        // --- Adaptive Debounce ---
        const now = performance.now();
        const debounceDelay = (now - ResearchSessionState.getLastResearchActionTime() > 500) ? 10 : 30;
        scheduleResearchAction("click", debounceDelay, "[Research DEBUG] Debounced click ignored due to state change");
    } else {
        if (DEBUG_MODE) console.warn(`[Research DEBUG] click ignored occupied coordinate: ${x},${y} [${toNotation(x, y)}]`);
    }
};

// 研究モード中の「待った」
window.backendAPI_research_undo = function() {
    if (!isResearchMode || GameState.getMoveHistory().length === 0) return;
    GameState.popLastMove();
    GameState.rebuildBoardFromHistory(); // 変更
    engineRuntime.cancelIdleWait();
    clearResearchWatchdog();
    clearResearchRecoveryTimer();
    ResearchSessionState.invalidateResearchPosition(GameState.getBoardKey());
    
    sendToRenderer('undo_result', { moveHistory: GameState.getMoveHistory() });
    
    // --- Adaptive Debounce ---
    const now = performance.now();
    const debounceDelay = (now - ResearchSessionState.getLastResearchActionTime() > 500) ? 30 : 150;
    scheduleResearchAction("undo", debounceDelay);
};

// ---------------------------------------------------------
// AI ロジック
// ---------------------------------------------------------

function selectLowStrengthMove(defaultX, defaultY) {
    if (!SearchState.getCurrentCandidates() || SearchState.getCurrentCandidates().length === 0) return { x: defaultX, y: defaultY };
    let validCandidates = SearchState.getCurrentCandidates().filter(c => c !== undefined && c !== null);
    if (validCandidates.length === 0) return { x: defaultX, y: defaultY };
    validCandidates.sort((a, b) => b.score - a.score);
    const bestMove = validCandidates[0];
    const bestScore = bestMove.score;

    if (currentMissMateRate > 0) {
        const mateThresholdScore = 30000 - currentMissMateRate;
        const isLongMate = (s) => s > 20000 && s <= mateThresholdScore;
        if (validCandidates.some(c => isLongMate(c.score))) {
            const nonLongMateMoves = validCandidates.filter(c => !isLongMate(c.score));
            if (nonLongMateMoves.length > 0) {
                validCandidates = nonLongMateMoves;
                console.log(`[LowLevel AI] Missed long mate (M${currentMissMateRate}+).`);
            }
        }
    }

    const isBlunderTurn = (Math.random() * 100 < currentBlunderRate);
    if (isBlunderTurn && bestScore > -100) {
        const blunderMoves = SearchState.getCurrentCandidates().filter(c => {
            const diff = bestScore - c.score;
            return diff >= 300 && c.score > -16000;
        });
        if (blunderMoves.length > 0) {
            const blunderMove = blunderMoves[Math.floor(Math.random() * blunderMoves.length)];
            broadcastLog(`\x1b[31m[LowLevel AI] 😱 BLUNDER TRIGGERED! (Rate: ${currentBlunderRate}%)\x1b[0m Selected: ${blunderMove.score}`);
            return blunderMove;
        }
    }

    let filtered = validCandidates.filter(c => c.score > currentBlunderThreshold);
    if (filtered.length === 0) {
        const fallbackMove = createDefaultEngineMove(defaultX, defaultY, validCandidates);
        const scoreText = fallbackMove.score !== undefined ? fallbackMove.score : "unknown";
        console.log(`\x1b[33m[LowLevel AI]\x1b[0m All candidates below threshold. Selected engine move: ${toNotation(defaultX, defaultY)} Score=${scoreText}`);
        return fallbackMove;
    }
    const naturalMoves = filtered.filter(c => {
        const makesFour = checksFourOnBoard(GameState.getServerBoard(), c.x, c.y, aiColorGlobal);
        if (makesFour && (bestScore - c.score >= 30)) return false;
        return true;
    });
    if (naturalMoves.length > 0) filtered = naturalMoves;
    const randomIndex = Math.floor(Math.random() * filtered.length);
    const selected = filtered[randomIndex];
    const moveStr = toNotation(selected.x, selected.y);
    const pvString = (selected.pv && selected.pv.length > 0) ? selected.pv.join(" ") : "";
    broadcastLog(`\x1b[36m[LowLevel AI]\x1b[0m Random Select: ${moveStr} (Score: ${selected.score}) PV: ${pvString}`);
    return selected;
}

// HTML側「人間の強豪らしい打ち筋」の設定内容
function selectHumanLikeMove(candidates, defaultX, defaultY) {
    if (!candidates || candidates.length === 0) return { x: defaultX, y: defaultY };

    const sorted = [...candidates].filter(c => c !== undefined && c !== null).sort((a, b) => b.score - a.score);
    if (sorted.length === 0) return { x: defaultX, y: defaultY };
    let best = sorted[0];

    if (best.score >= 29970) {
        console.log(`[HumanStyle] Short Mate found. Executing best move.`); return best;
    }
    if (GameState.getMoveHistory().length < 20) {
        if (sorted.length >= 2) {
            const second = sorted[1];
            if ((best.score - second.score) >= 100) {
                console.log(`[HumanStyle-Opening] Best move is dominant. Selected Best.`); return best;
            } else {
                const selected = (Math.random() < 0.5) ? second : best;
                console.log(`[HumanStyle-Opening] Random selection. Selected: ${selected === second ? "2nd" : "Best"}`); return selected;
            }
        } else return best;
    }

    const isLongMate = (s) => s > 20000 && s <= 29969;
    let filtered = [...sorted];
    if (sorted.some(c => isLongMate(c.score))) {
        const nonMateMoves = sorted.filter(c => c.score <= 20000);
        if (nonMateMoves.length > 0) filtered = nonMateMoves;
    }

    const currentBestScore = filtered[0].score;
    const rate = (currentBlunderRate > 0) ? currentBlunderRate : 2;
    if ((Math.random() * 100 < rate) && currentBestScore > -100) {
        const blunderMoves = filtered.filter(c => {
            const diff = currentBestScore - c.score;
            return diff >= 300 && c.score <= currentBlunderThreshold && c.score > -16000;
        });
        if (blunderMoves.length > 0) {
            const blunderMove = blunderMoves[Math.floor(Math.random() * blunderMoves.length)];
            broadcastLog(`\x1b[31m[HumanStyle] 😱 BLUNDER TRIGGERED! (Rate: ${rate}%)\x1b[0m Selected: ${blunderMove.score}`);
            return blunderMove;
        }
    }

    let safeMoves = filtered.filter(c => {
        const diff = currentBestScore - c.score;
        return !(diff >= 300 && c.score <= currentBlunderThreshold);
    });
    if (safeMoves.length === 0) {
        const fallbackMove = createDefaultEngineMove(defaultX, defaultY, sorted);
        const scoreText = fallbackMove.score !== undefined ? fallbackMove.score : "unknown";
        console.log(`[HumanStyle] All candidates filtered out. Selected engine move: ${toNotation(defaultX, defaultY)} Score=${scoreText}`);
        return fallbackMove;
    }

    const naturalMoves = safeMoves.filter(c => {
        if (safeMoves.length === 1) return true;
        const bestMove = safeMoves[0];
        const bestMakesFour = checksFourOnBoard(GameState.getServerBoard(), bestMove.x, bestMove.y, aiColorGlobal);
        let referenceScore = currentBestScore;
        if (bestMakesFour) {
            const nextNonFourMove = safeMoves.find(m => !checksFourOnBoard(GameState.getServerBoard(), m.x, m.y, aiColorGlobal));
            if (nextNonFourMove) referenceScore = nextNonFourMove.score;
        }
        const cMakesFour = checksFourOnBoard(GameState.getServerBoard(), c.x, c.y, aiColorGlobal);
        if (cMakesFour && (referenceScore - c.score >= 30)) return false;
        return true;
    });
    if (naturalMoves.length > 0) filtered = naturalMoves; else filtered = safeMoves;

    const r = Math.random() * 100;
    let selected = filtered[0];
    let type = "Best(50%)";

    if (r < 50) selected = filtered[0];
    else if (r < 70) {
        if (filtered.length > 1) { selected = filtered[1]; type = "2nd(20%)"; }
        else { selected = filtered[0]; type = "Best"; }
    } else if (r < 90) {
        if (filtered.length > 2) { selected = filtered[2]; type = "3rd(20%)"; }
        else { selected = filtered[0]; type = "Best"; }
    } else {
        const restPool = [];
        for (let i = 3; i < filtered.length; i++) restPool.push({ m: filtered[i], t: `${i+1}th` });
        if (restPool.length > 0) {
            const pick = restPool[Math.floor(Math.random() * restPool.length)];
            selected = pick.m; type = `${pick.t}(10% pool)`;
        } else selected = filtered[0];
    }
    console.log(`[HumanStyle] Selected ${type}. Score: ${selected.score}`);
    return selected;
}

// =========================================================
// ページロード時の初期化
// =========================================================
window.backendAPI_init = function() {
    engineRuntime.ensureReady(); // Preload engine

    try {
        sendHistoryList();
    } catch(e) { console.error('history load error:', e); }
    try {
        const quizzes = loadQuizList();
        if (quizzes) sendToRenderer('quiz_list_data', quizzes);
    } catch(e) { if (DEBUG_MODE) console.error('quiz load error:', e); }
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(window.backendAPI_init, 100));
} else {
    setTimeout(window.backendAPI_init, 100);
}
