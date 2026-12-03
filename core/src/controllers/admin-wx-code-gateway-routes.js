const { GATEWAY_LIMITS } = require('../services/wx-code-gateway/server');
const { normalizeOpenids } = require('../services/wx-code-gateway/config-store');

/** 合并新版 openid 与旧版账号 ID（换算成当前账号的 openid），对外统一以 openid 表示开放范围。 */
function resolveOpenOpenids(config, accounts) {
  const openids = new Set(config.openids || []);
  const legacyIds = new Set(config.accountIds || []);
  for (const account of accounts) {
    if (account.openid && legacyIds.has(String(account.id))) openids.add(account.openid);
  }
  return [...openids];
}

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
    const accounts = context.listWxAccounts();
    return {
      config: {
        enabled: config.enabled,
        token: config.token,
        apps: config.apps,
        openids: resolveOpenOpenids(config, accounts),
        updatedAt: config.updatedAt,
      },
      status: context.gateway.getStatus(),
      limits: GATEWAY_LIMITS,
      accounts: accounts.map(account => ({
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
      if (body.openids !== undefined || body.accountIds !== undefined) {
        const openids = new Set(normalizeOpenids(body.openids));
        // 兼容旧版前端仍按账号 ID 提交：换算成 openid，已删除的账号 ID 直接忽略，不再阻断保存。
        if (Array.isArray(body.accountIds)) {
          const requested = new Set(body.accountIds.map(id => String(id)));
          for (const account of context.listWxAccounts()) {
            if (account.openid && requested.has(String(account.id))) openids.add(account.openid);
          }
        }
        patch.openids = [...openids];
        patch.accountIds = [];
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
