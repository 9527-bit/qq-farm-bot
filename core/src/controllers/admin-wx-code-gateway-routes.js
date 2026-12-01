const { GATEWAY_LIMITS } = require('../services/wx-code-gateway/server');

/**
 * 内部微信 Code 网关的管理员配置接口。网关 Token 可签发微信 Code，仅管理员可读写。
 */
function registerAdminWxCodeGatewayRoutes({ app, provider, requireAdminRole, logger }) {
  function getContext(res) {
    const context = provider && typeof provider.getWxCodeGatewayContext === 'function'
      ? provider.getWxCodeGatewayContext()
      : null;
    if (!context) {
      res.status(503).json({ ok: false, error: 'Code 网关未初始化' });
      return null;
    }
    return context;
  }

  function buildSnapshot(context) {
    const config = context.configStore.get();
    return {
      config: {
        enabled: config.enabled,
        token: config.token,
        apps: config.apps,
        accountIds: config.accountIds,
        updatedAt: config.updatedAt,
      },
      status: context.gateway.getStatus(),
      limits: GATEWAY_LIMITS,
      accounts: context.listWxAccounts().map(account => ({
        id: account.id,
        name: account.name,
        username: account.username,
        openid: account.openid,
        credentialReady: account.credentialReady,
        blocked: account.blocked,
      })),
      recentCalls: context.gateway.getRecentCalls(30),
    };
  }

  app.get('/api/admin/wx-code-gateway', requireAdminRole, (req, res) => {
    const context = getContext(res);
    if (!context) return;
    try {
      res.json({ ok: true, data: buildSnapshot(context) });
    } catch (error) {
      res.status(500).json({ ok: false, error: (error && error.message) || '读取 Code 网关配置失败' });
    }
  });

  app.post('/api/admin/wx-code-gateway', requireAdminRole, (req, res) => {
    const context = getContext(res);
    if (!context) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      const patch = {};
      if (body.enabled !== undefined) patch.enabled = body.enabled === true;
      if (body.apps !== undefined) patch.apps = body.apps;
      if (body.accountIds !== undefined) {
        const known = new Set(context.listWxAccounts().map(account => String(account.id)));
        const requested = Array.isArray(body.accountIds) ? body.accountIds.map(id => String(id)) : [];
        const unknown = requested.filter(id => !known.has(id));
        if (unknown.length) {
          return res.status(400).json({ ok: false, error: `账号不存在或不是微信账号: ${unknown.slice(0, 5).join(', ')}` });
        }
        patch.accountIds = requested;
      }
      context.configStore.update(patch);
      if (logger && typeof logger.info === 'function') {
        logger.info('wx code gateway config updated', {
          by: req.currentUser && req.currentUser.username,
          enabled: patch.enabled,
        });
      }
      res.json({ ok: true, data: buildSnapshot(context) });
    } catch (error) {
      res.status(Number(error && error.status) || 500).json({ ok: false, error: (error && error.message) || '保存 Code 网关配置失败' });
    }
  });

  app.post('/api/admin/wx-code-gateway/token', requireAdminRole, (req, res) => {
    const context = getContext(res);
    if (!context) return;
    try {
      context.configStore.regenerateToken();
      if (logger && typeof logger.info === 'function') {
        logger.info('wx code gateway token regenerated', { by: req.currentUser && req.currentUser.username });
      }
      res.json({ ok: true, data: buildSnapshot(context) });
    } catch (error) {
      res.status(500).json({ ok: false, error: (error && error.message) || '重置 Token 失败' });
    }
  });
}

module.exports = { registerAdminWxCodeGatewayRoutes };
