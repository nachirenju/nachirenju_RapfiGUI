/**
 * 設定画面のタブ切り替えと、ルール設定の表示を管理するモジュール。
 *
 * 主な役割:
 * - 設定モーダル内のタブ切り替え（ボタンは data-tab で対応付け）
 * - 開局ルール選択に応じた説明の切り替え
 */

import { OPENING_RULES, normalizeOpeningRule } from '../../game/taraguchi.js';

export function installSettingsExtraMethods(proto) {
    proto.switchTab = function(tabName) {
        const modal = document.getElementById('engineModal');
        if (!modal) return;
        const tab = modal.querySelector(`#tab-${tabName}`) ? tabName : 'game';
        modal.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.tab === tab);
        });
        modal.querySelectorAll('.tab-content').forEach(content => {
            content.classList.toggle('active', content.id === `tab-${tab}`);
        });
    };

    proto.updateOpeningRuleUi = function() {
        const select = document.getElementById('openingRule');
        const rule = normalizeOpeningRule(select?.value);
        if (select) select.value = rule;
        const standard = document.getElementById('ruleDescStandard');
        const taraguchi = document.getElementById('ruleDescTaraguchi10');
        if (standard) standard.style.display = rule === OPENING_RULES.STANDARD ? '' : 'none';
        if (taraguchi) taraguchi.style.display = rule === OPENING_RULES.TARAGUCHI10 ? '' : 'none';
    };
}
