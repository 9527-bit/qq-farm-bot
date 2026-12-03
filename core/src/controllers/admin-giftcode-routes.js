/**
 * 口令 / 礼包码兑换路由。
 *
 * 调度取舍：
 *   - 串行，号与号之间留 400ms 间隔，避免同一口令并发打网关触发风控。
 *   - 单号失败不影响后面的号，逐号收集结果返回。
 *   - 严格遵循多用户隔离：在执行任何兑换前校验每一个目标账号的访问权限，越权直接 403。
 */

const MAX_ACCOUNTS_PER_REQUEST = 20;
const ACCOUNT_GAP_MS = 400;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeAccountIds(input, fallback, resolveAccountReference) {
  const resolveRef = typeof resolveAccountReference === "function"
    ? (ref) => String(resolveAccountReference(ref) || "").trim()
    : (ref) => String(ref || "").trim();
  const list = Array.isArray(input) ? input : [];
  const rawIds = list.map((item) => String(item ?? "").trim()).filter(Boolean);
  const resolved = rawIds.map((item) => resolveRef(item) || item).filter(Boolean);
  const unique = [...new Set(resolved)];
  if (unique.length > 0) return unique;
  const fallbackId = String(fallback || "").trim();
  return fallbackId ? [fallbackId] : [];
}

function registerAdminGiftCodeRoutes({
  app,
  provider,
  getAccountIdFromRequest,
  resolveAccountReference,
  canAccessAccount,
  sendProviderError,
  accountGapMs = ACCOUNT_GAP_MS,
}) {
  /**
   * POST /api/giftcode/redeem
   * body: { code: string, accountIds?: string[] }
   * 不传 accountIds 时只兑换当前账号（沿用 x-account-id）。
   */
  app.post("/api/giftcode/redeem", async (req, res) => {
    try {
      const code = String((req.body && req.body.code) ?? "").trim();
      if (!code) {
        return res.status(400).json({ ok: false, error: "请输入口令码" });
      }

      const fallbackId = typeof getAccountIdFromRequest === "function"
        ? getAccountIdFromRequest(req)
        : "";
      const accountIds = normalizeAccountIds(
        req.body && req.body.accountIds,
        fallbackId,
        resolveAccountReference,
      );
      if (accountIds.length === 0) {
        return res.status(400).json({ ok: false, error: "请选择要兑换的账号" });
      }
      if (accountIds.length > MAX_ACCOUNTS_PER_REQUEST) {
        return res.status(400).json({
          ok: false,
          error: `一次最多兑换 ${MAX_ACCOUNTS_PER_REQUEST} 个账号`,
        });
      }

      if (typeof canAccessAccount === "function") {
        for (const accountId of accountIds) {
          if (!canAccessAccount(req, accountId)) {
            return res.status(403).json({ ok: false, error: "无权访问此账号" });
          }
        }
      }

      const results = [];
      for (let i = 0; i < accountIds.length; i += 1) {
        const accountId = accountIds[i];
        try {
          const data = await provider.redeemGiftCode(accountId, code);
          results.push({
            accountId,
            ok: true,
            code: data.code,
            items: data.items || [],
            message: data.message || "兑换成功",
            bodyBytes: data.bodyBytes || 0,
          });
        } catch (error) {
          const message = String((error && error.message) || "兑换失败");
          const outcomeUnknown = Boolean(error && error.outcomeUnknown) || /API Timeout/i.test(message);
          results.push({
            accountId,
            ok: false,
            code: String((error && error.code) || ""),
            serverCode: Number(error && error.serverCode) || 0,
            outcomeUnknown,
            message: message.replace(/^\S*错误:\s*code=\d+\s*/, "") || "兑换失败",
          });
        }
        if (i < accountIds.length - 1 && accountGapMs > 0) {
          await sleep(accountGapMs);
        }
      }

      const successCount = results.filter((item) => item.ok).length;
      const unknownCount = results.filter((item) => !item.ok && item.outcomeUnknown).length;
      res.json({
        ok: true,
        data: {
          code,
          total: results.length,
          successCount,
          failedCount: results.length - successCount,
          unknownCount,
          results,
        },
        message: successCount === results.length
          ? `${successCount} 个账号兑换成功`
          : `成功 ${successCount} 个，失败 ${results.length - successCount} 个${unknownCount ? `（其中 ${unknownCount} 个结果未知）` : ""}`,
      });
    } catch (error) {
      if (typeof sendProviderError === "function") {
        sendProviderError(res, error);
      } else {
        res.status(500).json({ ok: false, error: error.message || "兑换失败" });
      }
    }
  });
}

module.exports = {
  registerAdminGiftCodeRoutes,
  normalizeAccountIds,
  MAX_ACCOUNTS_PER_REQUEST,
  ACCOUNT_GAP_MS,
};
