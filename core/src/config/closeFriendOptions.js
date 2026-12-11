/**
 * 密友「关系类型」与「称谓」选项的唯一配置源。
 *
 * 数据来源（官方客户端配置表）：
 *   - 关系：mainscene/FriendIntimacyRelation
 *     1 恋人（上限 1 人）/ 2 姐妹 / 3 兄弟 / 4 农友（各 5 人），全部要求亲密度满 100。
 *   - 称谓：mainscene/FriendIntimacyRemark，4 种关系各 8 项，共 32 项。
 *   - 等级：mainscene/FriendIntimacyLevel，Lv1 100 / Lv2 400 / Lv3 700 / Lv4 1000。
 */

const RELATION_CATALOG = [
    { type: 1, name: '恋人', verified: true, maxCount: 1, minIntimacy: 100 },
    { type: 2, name: '姐妹', verified: true, maxCount: 5, minIntimacy: 100 },
    { type: 3, name: '兄弟', verified: true, maxCount: 5, minIntimacy: 100 },
    { type: 4, name: '农友', verified: true, maxCount: 5, minIntimacy: 100 },
];

const RELATION_TYPE_NAMES = Object.fromEntries(
    RELATION_CATALOG.map(item => [item.type, item.name]),
);

const REMARK_CATALOG = [
    { relationType: 1, options: ['恋人', '小宝贝', '亲爱的', '死鬼', '媳妇', '老婆', '护主犬', '偷心大盗'] },
    { relationType: 2, options: ['姐妹', '闺蜜', '塑料姐妹', '哈基蜜', '鸭头', '臭宝儿', '宝子', '亲亲'] },
    { relationType: 3, options: ['兄弟', '老弟', '好厚米', '义父', '逆子', '哥儿们', '老铁', '狐朋狗友'] },
    { relationType: 4, options: ['农友', '大冤种', '组织成员', '臭宝', '搭子', '仓兜兜', '大腿', '死党'] },
];

function getCloseFriendOptions() {
    return {
        relations: RELATION_CATALOG.map(item => ({ ...item })),
        remarks: REMARK_CATALOG.map(item => ({
            relationType: item.relationType,
            relationName: RELATION_TYPE_NAMES[item.relationType] || '',
            options: [...item.options],
        })),
        levels: [
            { level: 1, intimacyNeed: 100, unlockDesc: '获得密友专属帮助提示框' },
            { level: 2, intimacyNeed: 400, unlockDesc: '获得密友专属头像框' },
            { level: 3, intimacyNeed: 700, unlockDesc: '获得密友专属铭牌' },
            { level: 4, intimacyNeed: 1000, unlockDesc: '解锁密友帮收、帮种功能' },
        ],
    };
}

module.exports = {
    RELATION_CATALOG,
    RELATION_TYPE_NAMES,
    REMARK_CATALOG,
    getCloseFriendOptions,
};
