/**
 * Taraguchi-10 開局のレンダラー側 UI モジュール。
 *
 * バックエンドの taraguchi_state（状態コード）を受け取り、操作パネル（交換・5手目の選び方・提示の確定）、
 * 盤上の着手範囲／5手目候補の印を描画する。盤のクリックは開局中だけここで先に処理する。
 * 表示文は翻訳辞書（public/lang.js）に登録された固定フレーズだけで組み立てる。
 */

import * as backendCommands from '../ipc/backend-commands.js';
import { BOARD_SIZE, BLACK, EMPTY, MARGIN, CELL_SIZE } from '../board/renju-engine.js';
import {
    OPENING_RULES,
    TARAGUCHI_OFFER_COUNT,
    findSymmetricOffer,
    getAreaSizeLabel,
    isInsideArea,
    isResumableOpening,
    normalizeOpeningRule
} from '../../game/taraguchi.js';

const CENTER = 7;

const ERROR_TEXT = {
    'outside-area': '着手範囲の外です',
    'not-now': '今は着手できません',
    'offer-count': '5手目の候補はちょうど10個必要です',
    'offer-point': '置けない場所が含まれています',
    'offer-symmetric': '同型（対称）になる候補が含まれています',
    'not-offer': '印の中から選んでください'
};

const colorText = (color) => (color === BLACK ? '黒' : '白');

function toNotation(x, y) {
    return `${String.fromCharCode(65 + x)}${BOARD_SIZE - y}`;
}

function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

export function installTaraguchiUiMethods(proto) {
    /** 設定画面で選ばれている開局ルール。 */
    proto.getOpeningRuleSetting = function() {
        return normalizeOpeningRule(document.getElementById('openingRule')?.value);
    };

    proto.isTaraguchiActive = function() {
        return Boolean(this.gameActive && this.taraguchiState?.active);
    };

    proto.isTaraguchiOpeningActive = function() {
        return this.isTaraguchiActive() && this.taraguchiState.phase !== 'done';
    };

    /** 人間の石の色（Taraguchi-10 では交換で変わる）。観戦は 0。 */
    proto.getHumanPlayerColor = function() {
        if (this.isTaraguchiActive()) return this.taraguchiState.playerColor;
        return parseInt(document.getElementById('playerColor')?.value, 10) || 0;
    };

    /**
     * 対局開始前のチェック。Taraguchi-10 は空の盤面から始めるため、石があればリセットを確認する。
     * 開始してよければ true。
     */
    /**
     * 「対局開始」（盤面に石があるときは「新規開始」）を押したときの準備。
     * Taraguchi-10 は空の盤面から始めるので、確認なしでリセットする（ボタン名が「新規開始」になっている）。
     */
    proto.prepareTaraguchiStart = function() {
        this.taraguchiState = null;
        this.taraguchiOfferDraft = [];
        if (this.getOpeningRuleSetting() !== OPENING_RULES.TARAGUCHI10) return true;
        if (this.moveHistory.length === 0) return true;
        this.resetBoard();
        this.fullGameHistory = [];
        return true;
    };

    /**
     * 今の局面から始められるか。
     * 5手以上なら通常の対局として続け、5手未満なら開局（交換・着手範囲）の途中から続ける。
     */
    proto.canStartTaraguchiFromHere = function() {
        if (this.gameActive || this.getOpeningRuleSetting() !== OPENING_RULES.TARAGUCHI10) return false;
        return this.moveHistory.length >= 5 || isResumableOpening(this.moveHistory);
    };

    proto.startGameFromCurrentPosition = function() {
        if (!this.canStartTaraguchiFromHere()) return;
        this.startGame({ fromCurrentPosition: true });
    };

    /** 終局後、Taraguchi-10 では開始ボタンを「新規開始」と「この局面から」に分ける。 */
    proto.updateTaraguchiStartButtons = function() {
        const startBtn = this.gameControlBtn || document.getElementById('btnStart');
        const fromHereBtn = document.getElementById('btnStartFromHere');
        if (!startBtn || !fromHereBtn) return;
        const row = startBtn.closest('.nav-row-actions');
        const split = !this.gameActive
            && this.getOpeningRuleSetting() === OPENING_RULES.TARAGUCHI10
            && this.moveHistory.length > 0;
        if (!this.gameActive) {
            startBtn.textContent = this.translateUiText(split ? '新規開始' : '対局開始');
        }
        const showFromHere = split && this.canStartTaraguchiFromHere();
        fromHereBtn.style.display = showFromHere ? '' : 'none';
        fromHereBtn.disabled = !this.engineReady;
        row?.classList.toggle('tg-ended', showFromHere);
    };

    // ---------------------------------------------------------
    // バックエンドからの状態
    // ---------------------------------------------------------

    proto.applyTaraguchiState = function(data) {
        if (!data || !data.active) {
            this.taraguchiState = null;
            this.taraguchiOfferDraft = [];
            this.renderTaraguchiPanel();
            this.drawBoard();
            this.updateTakebackButton();
            return;
        }

        this.taraguchiState = data;
        // 提示の入力中以外は下書きを捨てる（提示が拒否された場合は入力中のまま残す）
        if (data.phase !== 'offer-input') this.taraguchiOfferDraft = [];

        // 盤面の同期（提示から選ばれた5手目・拒否された着手の取り消しなど）
        const localKey = this.getResearchBoardKey(this.moveHistory);
        const serverKey = this.getResearchBoardKey(data.moveHistory || []);
        if (localKey !== serverKey) {
            this.moveHistory = (data.moveHistory || []).map(move => ({ ...move }));
            this.fullGameHistory = this.moveHistory.map(move => ({ ...move }));
            this.resetBoardTo(this.moveHistory);
            const last = this.moveHistory[this.moveHistory.length - 1];
            this.lastMove = last ? { x: last.x, y: last.y } : null;
        }

        if (this.gameActive) {
            if (data.phase === 'done') {
                const humanTurn = !data.isAiVsAi && data.nextColor === data.playerColor;
                this.isPlayerTurn = humanTurn;
                this.activeSide = data.activeSide;
                const turnText = data.isAiVsAi
                    ? (data.nextColor === BLACK ? '黒番AI思考中...' : '白番AI思考中...')
                    : (humanTurn ? 'あなたの番です' : 'Rapfi思考中...');
                const eventText = this.getTaraguchiEventText(data.event);
                this.statusEl.innerHTML = (eventText ? `<span class="tg-status-event">${escapeHtml(eventText)}</span><br>` : '')
                    + `<span>${escapeHtml(turnText)}</span>`;
            } else {
                // 交換・5手目の選び方の判断中も盤に打てる（打てば「交換しない／9×9 に1手」）
                this.isPlayerTurn = ['player-move', 'swap', 'fifth-choice'].includes(data.phase);
                this.activeSide = data.activeSide;
                this.statusEl.textContent = this.getTaraguchiInstruction(data);
            }
            if (Number.isFinite(data.playerTime)) this.timers.player = data.playerTime;
            if (Number.isFinite(data.aiTime)) this.timers.rapfi = data.aiTime;
            this.lastTick = performance.now();
            this.updateTimerUI();
        }

        this.renderTaraguchiPanel();
        this.drawBoard();
        this.updateTakebackButton();
    };

    proto.getTaraguchiInstruction = function(data = this.taraguchiState) {
        if (!data) return '';
        switch (data.phase) {
            case 'player-move': return 'あなたの番です';
            case 'swap': return '交換するか、そのまま打ってください';
            case 'fifth-choice': return '5手目を枠内に打つか、10個提示してください';
            case 'offer-input': return '5手目の候補を10個置いてください';
            case 'choose-offer': return '印から黒の5手目を1つ選んでください';
            case 'ai':
                if (data.aiTask === 'swap') return 'Rapfiが交換するか考えています...';
                if (data.aiTask === 'offer') return 'Rapfiが5手目の提示を考えています...';
                if (data.aiTask === 'choose') return 'Rapfiが5手目を選んでいます...';
                if (data.isAiVsAi) return data.nextColor === BLACK ? '黒番AI思考中...' : '白番AI思考中...';
                return 'Rapfi思考中...';
            default: return '';
        }
    };

    proto.getTaraguchiEventText = function(event) {
        if (!event) return '';
        const byAi = event.who === 'ai';
        if (event.type === 'swap') {
            if (byAi) return event.swapped ? 'Rapfiは黒白を交換しました' : 'Rapfiは交換しませんでした';
            return event.swapped ? '黒白を交換しました' : '交換しませんでした';
        }
        if (event.type === 'offer') {
            return byAi ? 'Rapfiが5手目を10個提示しました' : '5手目を10個提示しました';
        }
        if (event.type === 'choose') {
            const notation = Number.isInteger(event.x) ? ` ${toNotation(event.x, event.y)}` : '';
            return `${byAi ? 'Rapfiが5手目を選びました:' : '5手目を選びました:'}${notation}`;
        }
        return '';
    };

    // ---------------------------------------------------------
    // 操作パネル
    // ---------------------------------------------------------

    /**
     * 開局中の操作を描画する。盤の上には何も足さず（盤が動かないように）、
     * 下の操作ボタン行の「挑戦」「研究」などを隠してそこに交換などのボタンを出す。案内文はステータス欄に出す。
     */
    proto.renderTaraguchiPanel = function() {
        const actionsEl = document.getElementById('taraguchiActions');
        const row = actionsEl?.closest('.nav-row-actions');
        const data = this.taraguchiState;
        const active = Boolean(this.gameActive && data?.active);

        // 時計の名前に石の色を添える（交換で色が変わるため）
        const playerLabel = document.querySelector('#playerTimerBox .timer-label');
        const rapfiLabel = document.querySelector('#rapfiTimerBox .timer-label');
        if (active && !data.isAiVsAi && playerLabel && rapfiLabel) {
            playerLabel.textContent = `あなた (${colorText(data.playerColor)})`;
            rapfiLabel.textContent = `Rapfi (${colorText(data.aiColor)})`;
        }

        const opening = active && data.phase !== 'done';
        row?.classList.toggle('tg-opening', opening);
        if (!actionsEl) return;
        if (!opening) {
            actionsEl.innerHTML = '';
            actionsEl.style.display = 'none';
            return;
        }

        let actions = '';
        if (data.phase === 'swap') {
            actions = `<button class="nav-btn action-btn tg-btn tg-btn-primary" data-tg-action="swap-yes">交換する</button>
                <button class="nav-btn action-btn tg-btn" data-tg-action="swap-no">交換しない</button>`;
        } else if (data.phase === 'fifth-choice') {
            actions = '<button class="nav-btn action-btn tg-btn tg-btn-primary" data-tg-action="fifth-offer">10個提示する</button>';
        } else if (data.phase === 'offer-input') {
            const count = (this.taraguchiOfferDraft || []).length;
            actions = `<button class="nav-btn action-btn tg-btn tg-btn-primary" data-tg-action="offer-submit" ${count === TARAGUCHI_OFFER_COUNT ? '' : 'disabled'}><span>提示を確定</span> ${count}/${TARAGUCHI_OFFER_COUNT}</button>
                <button class="nav-btn action-btn tg-btn" data-tg-action="offer-clear" ${count > 0 ? '' : 'disabled'}>クリア</button>`;
        }
        actionsEl.innerHTML = actions;
        actionsEl.style.display = actions ? 'contents' : 'none';
        actionsEl.querySelectorAll('[data-tg-action]').forEach(btn => {
            btn.addEventListener('click', () => this.handleTaraguchiAction(btn.dataset.tgAction));
        });

        // ステータス欄: 直前の出来事 / 今やること / 補足またはエラー
        const lines = [];
        const eventText = this.getTaraguchiEventText(data.event);
        if (eventText) lines.push(`<span class="tg-status-event">${escapeHtml(eventText)}</span>`);
        lines.push(`<span>${escapeHtml(this.getTaraguchiInstruction(data))}</span>`);
        if (data.phase !== 'ai' && data.areaRadius !== null && data.areaRadius !== undefined) {
            lines.push(`<span class="tg-status-sub"><span>着手範囲:</span> <span>${escapeHtml(getAreaSizeLabel(data.areaRadius))}</span></span>`);
        }
        const errorText = this.taraguchiLocalError || (data.error ? ERROR_TEXT[data.error] : '');
        if (errorText) lines.push(`<span class="forbidden-msg">${escapeHtml(errorText)}</span>`);
        this.statusEl.innerHTML = lines.join('<br>');
    };

    proto.setTaraguchiLocalError = function(code) {
        this.taraguchiLocalError = code ? ERROR_TEXT[code] || '' : '';
        if (this.taraguchiErrorTimer) clearTimeout(this.taraguchiErrorTimer);
        if (this.taraguchiLocalError) {
            this.taraguchiErrorTimer = setTimeout(() => {
                this.taraguchiLocalError = '';
                this.taraguchiErrorTimer = null;
                this.renderTaraguchiPanel();
            }, 2500);
        }
        this.renderTaraguchiPanel();
    };

    proto.handleTaraguchiAction = function(action) {
        const data = this.taraguchiState;
        if (!this.isTaraguchiOpeningActive()) return;
        this.taraguchiLocalError = '';
        switch (action) {
            case 'swap-yes':
            case 'swap-no':
                if (data.phase !== 'swap') return;
                this.disableTaraguchiButtons();
                backendCommands.taraguchiSwapDecision(action === 'swap-yes');
                break;
            case 'fifth-single':
            case 'fifth-offer':
                if (data.phase !== 'fifth-choice') return;
                this.disableTaraguchiButtons();
                backendCommands.taraguchiFifthChoice(action === 'fifth-single' ? 'single' : 'offer');
                break;
            case 'offer-submit':
                if (data.phase !== 'offer-input') return;
                if ((this.taraguchiOfferDraft || []).length !== TARAGUCHI_OFFER_COUNT) {
                    this.setTaraguchiLocalError('offer-count');
                    return;
                }
                this.disableTaraguchiButtons();
                backendCommands.taraguchiSubmitOffers(this.taraguchiOfferDraft.map(p => ({ x: p.x, y: p.y })));
                break;
            case 'offer-clear':
                this.taraguchiOfferDraft = [];
                this.renderTaraguchiPanel();
                this.drawBoard();
                break;
        }
    };

    proto.disableTaraguchiButtons = function() {
        document.querySelectorAll('#taraguchiActions [data-tg-action]').forEach(btn => { btn.disabled = true; });
    };

    // ---------------------------------------------------------
    // 盤のクリック
    // ---------------------------------------------------------

    /** 開局中のクリックを処理する。ここで処理した（通常の着手処理に進めない）場合は true。 */
    proto.handleTaraguchiClick = function(x, y) {
        if (!this.isTaraguchiOpeningActive()) return false;
        const data = this.taraguchiState;

        if (data.phase === 'offer-input') {
            this.toggleTaraguchiOffer(x, y);
            return true;
        }
        if (data.phase === 'choose-offer') {
            if (!(data.offers || []).some(p => p.x === x && p.y === y)) {
                this.setTaraguchiLocalError('not-offer');
                return true;
            }
            this.playSound('move');
            backendCommands.taraguchiChooseOffer({ x, y });
            return true;
        }
        // 交換の判断中・5手目の選び方の判断中は、そのまま打てば「交換しない／9×9 に1手」として通す
        if (!['player-move', 'swap', 'fifth-choice'].includes(data.phase)) return true;
        if (!isInsideArea(x, y, data.areaRadius)) {
            this.setTaraguchiLocalError('outside-area');
            return true;
        }
        return false;
    };

    proto.toggleTaraguchiOffer = function(x, y) {
        const draft = this.taraguchiOfferDraft || (this.taraguchiOfferDraft = []);
        const index = draft.findIndex(p => p.x === x && p.y === y);
        if (index >= 0) {
            draft.splice(index, 1);
        } else {
            if (draft.length >= TARAGUCHI_OFFER_COUNT) {
                this.setTaraguchiLocalError('offer-count');
                return;
            }
            if (findSymmetricOffer(draft, { x, y }, this.moveHistory)) {
                this.setTaraguchiLocalError('offer-symmetric');
                return;
            }
            draft.push({ x, y });
            this.playSound('move');
        }
        this.taraguchiLocalError = '';
        this.renderTaraguchiPanel();
        this.drawBoard();
    };

    // ---------------------------------------------------------
    // 盤上の描画
    // ---------------------------------------------------------

    /** 次の手の着手範囲（石より下に描く）。 */
    proto.drawTaraguchiArea = function() {
        if (!this.isTaraguchiOpeningActive()) return;
        const radius = this.taraguchiState.areaRadius;
        if (radius === null || radius === undefined) return;

        const ctx = this.ctx;
        const half = CELL_SIZE / 2;
        const left = MARGIN + (CENTER - radius) * CELL_SIZE - half;
        const top = MARGIN + (CENTER - radius) * CELL_SIZE - half;
        const size = (radius * 2 + 1) * CELL_SIZE;

        ctx.save();
        // 範囲外を薄く暗くして、範囲内を目立たせる
        const boardLeft = MARGIN - half;
        const boardSize = BOARD_SIZE * CELL_SIZE;
        ctx.fillStyle = 'rgba(30, 41, 59, 0.10)';
        ctx.beginPath();
        ctx.rect(boardLeft, boardLeft, boardSize, boardSize);
        ctx.rect(left + size, top, -size, size); // 逆回りで穴を開ける
        ctx.fill('evenodd');

        ctx.fillStyle = 'rgba(0, 123, 255, 0.10)';
        ctx.fillRect(left, top, size, size);
        ctx.strokeStyle = 'rgba(0, 105, 230, 0.85)';
        ctx.lineWidth = 2.5;
        ctx.setLineDash([7, 4]);
        ctx.strokeRect(left, top, size, size);
        ctx.restore();
    };

    /** 5手目の候補の印（石より上に描く）。 */
    proto.drawTaraguchiMarks = function() {
        if (!this.isTaraguchiOpeningActive()) return;
        const data = this.taraguchiState;
        let points = [];
        let style = null;
        if (data.phase === 'offer-input') {
            points = this.taraguchiOfferDraft || [];
            style = { fill: 'rgba(0, 0, 0, 0.35)', stroke: '#111', label: '#fff' };
        } else if ((data.offers || []).length > 0) {
            points = data.offers;
            style = { fill: 'rgba(0, 0, 0, 0.30)', stroke: '#d00', label: '#fff' };
        }
        if (points.length === 0) return;

        const ctx = this.ctx;
        const radius = CELL_SIZE * 0.36;
        ctx.save();
        points.forEach((p, index) => {
            if (this.board?.[p.y]?.[p.x] !== EMPTY) return;
            const cx = MARGIN + p.x * CELL_SIZE;
            const cy = MARGIN + p.y * CELL_SIZE;
            ctx.beginPath();
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            ctx.fillStyle = style.fill;
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = style.stroke;
            ctx.stroke();
            ctx.fillStyle = style.label;
            ctx.font = `bold ${this.useLargeBoardText ? 15 : 11}px Arial`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(String(index + 1), cx, cy);
        });
        ctx.restore();
    };
}
