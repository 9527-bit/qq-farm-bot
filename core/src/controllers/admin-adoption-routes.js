function registerAdminAdoptionRoutes({ app, provider, store, getAccountIdFromRequest, canAccessAccount, sendProviderError }) {
    const resolvedStore = store || require('../models/store');
    const route = (verb, path, run) => app[verb](path, async (req, res) => {
        const accountId = getAccountIdFromRequest(req);
        if (!accountId) return res.status(400).json({ ok: false, error: '缺少账号标识' });
        if (!canAccessAccount(req, accountId)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await run(accountId, req);
            if (!res.headersSent && !res.locals?.requestTimedOut) res.json({ ok: true, data });
        } catch (error) { sendProviderError(res, error); }
    });
    route('get', '/api/ranch/options', () => require('../config/ranch-automation').RANCH_ANIMAL_OPTIONS);
    route('get', '/api/ranch/friend-blacklist', id => ({
        blacklist: resolvedStore.getRanchFriendBlacklist ? resolvedStore.getRanchFriendBlacklist(id) : [],
    }));
    route('post', '/api/ranch/friend-blacklist/toggle', (id, req) => {
        const result = resolvedStore.toggleRanchFriendBlacklist(id, req.body?.gid);
        if (provider && typeof provider.broadcastConfig === 'function') {
            provider.broadcastConfig(id);
        }
        return result;
    });
    route('get', '/api/ranch', (id, req) => provider.getRanchState(id, req.query.view || 'animals', req.query.shopId, req.query.hostGid));
    route('post', '/api/ranch/:action/quote', (id, req) => provider.prepareRanchAction(id, req.params.action, req.body || {}));
    route('post', '/api/ranch/:action', (id, req) => provider.operateRanch(id, req.params.action, req.body || {}));
    route('get', '/api/activities/muge', id => provider.getMugeActivity(id));
    route('post', '/api/activities/muge/:action', (id, req) => provider.operateMugeActivity(id, req.params.action, { answers: req.body?.answers, clear: req.body?.clear }));
    route('get', '/api/activities/muge/window', () => require('../models/adoption-activity-window').readWindow());

    // 以薯换福（2026-11-25 ~ 2026-12-09）：全部走账号归属权限校验（canAccessAccount）。
    route('get', '/api/activity-center/yishuhuanfu', id => provider.getCurrentYishuHuanfuActivity(id));
    route('get', '/api/activity-center/yishuhuanfu/catalog', id => provider.queryYishuHuanfuCatalog(id));
    route('get', '/api/activity-center/yishuhuanfu/records', id => provider.queryYishuHuanfuRecords(id));
    route('get', '/api/activity-center/yishuhuanfu/shop', (id, req) => provider.queryYishuHuanfuShop(id, req.query?.friendGid ?? null));
    route('get', '/api/activity-center/yishuhuanfu/friends', (id, req) => provider.scanYishuHuanfuFriendShops(id, {
        limit: req.query?.limit ?? null,
        force: req.query?.force === '1' || req.query?.force === 'true',
    }));
    route('post', '/api/activity-center/yishuhuanfu/seed/claim', id => provider.claimYishuHuanfuSeeds(id));
    route('post', '/api/activity-center/yishuhuanfu/sell', (id, req) => provider.sellYishuHuanfuSweetPotato(id, req.body?.friendGid ?? null, req.body?.count ?? null));
    route('post', '/api/activity-center/yishuhuanfu/exchange', (id, req) => provider.exchangeYishuHuanfuGoods(id, req.body?.index, req.body?.count ?? 1));
    route('post', '/api/activity-center/yishuhuanfu/quote/refresh', id => provider.refreshYishuHuanfuQuote(id));
    route('post', '/api/activity-center/yishuhuanfu/commission/claim', id => provider.claimYishuHuanfuCommission(id));
    route('post', '/api/activity-center/yishuhuanfu/share', id => provider.shareYishuHuanfuShop(id));
    route('post', '/api/activity-center/yishuhuanfu/share-key', (id, req) => provider.importYishuHuanfuShareKey(id, req.body?.gid, req.body?.text));
    route('post', '/api/activity-center/yishuhuanfu/share-key/remove', (id, req) => provider.forgetYishuHuanfuShareKey(id, req.body?.gid));
}
module.exports = { registerAdminAdoptionRoutes };
