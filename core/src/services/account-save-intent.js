/**
 * 账号身份 = platform + 稳定的游戏侧标识。
 *
 * 备注名是用户可重复填写的展示字段，两个不同区服/平台的账号完全可能同名，
 * 不能拿它当身份键，否则新增账号会静默覆盖已有账号的 platform 与 code。
 * 这里只认平台内唯一的标识：gid > 微信 openid > QQ uin。
 */

const EMPTY_IDENTITY = { platform: '', gid: '', openid: '', uin: '' };

function normalizePlatform(value) {
    const platform = String(value ?? '').trim().toLowerCase();
    return platform || 'qq';
}

function cleanIdentityValue(value) {
    const text = String(value ?? '').trim();
    if (!text || text === '0' || text === 'undefined' || text === 'null') return '';
    return text;
}

function resolveAccountIdentity(input) {
    const source = input || {};
    const identity = {
        platform: normalizePlatform(source.platform),
        gid: cleanIdentityValue(source.gid),
        openid: cleanIdentityValue(source.openid) || cleanIdentityValue(source.openId) || cleanIdentityValue(source.wxid),
        uin: cleanIdentityValue(source.uin) || cleanIdentityValue(source.qq),
    };
    if (identity.gid) return { ...identity, key: `${identity.platform}:gid:${identity.gid}` };
    if (identity.openid) return { ...identity, key: `${identity.platform}:openid:${identity.openid}` };
    if (identity.uin) return { ...identity, key: `${identity.platform}:uin:${identity.uin}` };
    return null;
}

/** 两个身份必须平台一致，且至少有一个稳定标识相等；备注名不参与比较。 */
function isSameAccountIdentity(left, right) {
    const a = resolveAccountIdentity(left);
    const b = resolveAccountIdentity(right);
    if (!a || !b || a.platform !== b.platform) return false;
    return ['gid', 'openid', 'uin'].some(field => !!a[field] && a[field] === b[field]);
}

/**
 * 解析“保存账号”请求的真实意图。
 *
 * - 显式 id：用户在某个已有账号上执行重新登录，直接更新该账号。
 * - 扫码身份命中同平台已有账号：同一游戏账号重新登录，更新凭据而不是新建。
 * - 其余情况（含备注同名但身份不同）：一律新建账号。
 */
function resolveAccountSaveIntent(input = {}) {
    const requestedId = String(input.requestedId ?? '').trim();
    const requestedName = String(input.requestedName || '').trim();
    const accounts = Array.isArray(input.accounts) ? input.accounts : [];
    const duplicateName = !!requestedName && accounts
        .some(account => String((account && account.name) || '').trim() === requestedName);
    const requestedIdentity = resolveAccountIdentity(input.identity);
    const identity = requestedIdentity
        ? {
            platform: requestedIdentity.platform,
            gid: requestedIdentity.gid,
            openid: requestedIdentity.openid,
            uin: requestedIdentity.uin,
        }
        : { ...EMPTY_IDENTITY };

    if (requestedId) {
        return { isUpdate: true, updateId: requestedId, match: 'id', duplicateName, identity };
    }
    if (requestedIdentity) {
        const identityOf = typeof input.identityOf === 'function' ? input.identityOf : (account => account);
        const matched = accounts.find((account) => {
            const current = identityOf(account);
            return !!current && isSameAccountIdentity(current, requestedIdentity);
        });
        const matchedId = String((matched && matched.id) || '').trim();
        if (matchedId) {
            return { isUpdate: true, updateId: matchedId, match: 'identity', duplicateName, identity };
        }
    }
    return { isUpdate: false, updateId: '', match: 'none', duplicateName, identity };
}

module.exports = {
    normalizePlatform,
    resolveAccountIdentity,
    isSameAccountIdentity,
    resolveAccountSaveIntent,
};
