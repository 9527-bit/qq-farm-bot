/**
 * 密友（CloseFriendService）路由，严格执行多用户账号归属校验（canAccessAccount）。
 */

const { getCloseFriendOptions } = require('../config/closeFriendOptions');

function requireAccessibleAccount(req, res, { getAccountIdFromRequest, canAccessAccount }) {
  const accountId = getAccountIdFromRequest(req);
  if (!accountId) {
    res.status(400).json({ ok: false, error: 'Missing x-account-id' });
    return null;
  }
  if (!canAccessAccount(req, accountId)) {
    res.status(403).json({ ok: false, error: '无权访问此账号' });
    return null;
  }
  return accountId;
}

function registerAdminCloseFriendRoutes({
  app,
  provider,
  getAccountIdFromRequest,
  canAccessAccount,
  sendProviderError,
}) {
  const access = { getAccountIdFromRequest, canAccessAccount };

  app.get('/api/close-friend/options', (_req, res) => {
    return res.json({ ok: true, data: getCloseFriendOptions() });
  });

  app.get('/api/close-friend', async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, access);
    if (!accountId) return;

    const force = req.query.refresh === 'true' || req.query.refresh === '1';
    try {
      const data = await provider.getCloseFriendOverview(accountId, force);
      return res.json({ ok: true, data });
    } catch (error) {
      return sendProviderError(res, error);
    }
  });

  app.post('/api/close-friend/apply', async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, access);
    if (!accountId) return;

    try {
      const data = await provider.applyCloseFriend(accountId, req.body?.gid, req.body?.relationType);
      return res.json({ ok: true, data });
    } catch (error) {
      return sendProviderError(res, error);
    }
  });

  app.post('/api/close-friend/accept', async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, access);
    if (!accountId) return;

    try {
      const data = await provider.acceptCloseFriend(accountId, req.body?.gid);
      return res.json({ ok: true, data });
    } catch (error) {
      return sendProviderError(res, error);
    }
  });

  app.post('/api/close-friend/reject', async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, access);
    if (!accountId) return;

    try {
      const data = await provider.rejectCloseFriend(accountId, req.body?.gid);
      return res.json({ ok: true, data });
    } catch (error) {
      return sendProviderError(res, error);
    }
  });

  app.post('/api/close-friend/dissolve', async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, access);
    if (!accountId) return;

    try {
      const data = await provider.dissolveCloseFriend(accountId, req.body?.gid);
      return res.json({ ok: true, data });
    } catch (error) {
      return sendProviderError(res, error);
    }
  });

  app.post('/api/close-friend/remark', async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, access);
    if (!accountId) return;

    try {
      const data = await provider.setCloseFriendRemark(accountId, req.body?.gid, req.body?.remark);
      return res.json({ ok: true, data });
    } catch (error) {
      return sendProviderError(res, error);
    }
  });

  app.post('/api/close-friend/claim-reward', async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, access);
    if (!accountId) return;

    try {
      const data = await provider.claimCloseFriendReward(accountId, req.body?.gid, req.body?.eventType);
      return res.json({ ok: true, data });
    } catch (error) {
      return sendProviderError(res, error);
    }
  });

  app.post('/api/close-friend/interactions/viewed', async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, access);
    if (!accountId) return;

    try {
      const data = await provider.markCloseFriendInteractionsViewed(accountId, req.body?.page);
      return res.json({ ok: true, data });
    } catch (error) {
      return sendProviderError(res, error);
    }
  });

  app.post('/api/close-friend/applications/viewed', async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, access);
    if (!accountId) return;

    try {
      const data = await provider.markCloseFriendApplicationsViewed(accountId, req.body?.gids);
      return res.json({ ok: true, data });
    } catch (error) {
      return sendProviderError(res, error);
    }
  });
}

module.exports = { registerAdminCloseFriendRoutes };
