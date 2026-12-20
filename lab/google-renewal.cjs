'use strict';

const { isConfigured, requestGoogleToken, verifyGoogleToken } = require('./google-oauth.cjs');

const RETRY_DELAYS = [30_000, 60_000, 180_000];
const COOLDOWN = 15 * 60_000;

async function refreshStoredAccount(token, options) {
  if (!isConfigured()) {
    return require('./google-native-refresh.cjs').refreshWithLanguageServer(token, options);
  }
  // A candidate is local to this exact saved credential. Never install it until both checks pass.
  const pending = options.pendingVerification;
  const candidate = pending?.expiresAt > Date.now() + 60_000
    ? pending : await requestGoogleToken(token, options);
  try {
    return await verifyGoogleToken(candidate, token, options);
  } catch (error) {
    if (error.retryableRenewal) options.onPendingVerification(candidate);
    throw error;
  }
}

function renewalFailure(job, error, previous) {
  const reauth = error.code === 'GOOGLE_REAUTH_REQUIRED';
  const attempts = error.retryableRenewal ? (previous?.attempts || 0) + 1 : 0;
  const delay = RETRY_DELAYS[attempts - 1] ?? COOLDOWN;
  const retryAt = reauth ? Infinity : Date.now() + delay;
  const message = error.renewalHint || (reauth ? '请重新登录这个 Google 账号。' : '自动续期未成功，点「切换」可重试。');
  return {
    value: job.value, pendingRefreshToken: job.pendingRefreshToken, nativeVerifiedAt: job.nativeVerifiedAt,
    pendingVerification: job.pendingVerification, attempts, retryAt,
    message: job.background || reauth || previous?.message ? message : undefined,
  };
}

module.exports = { refreshStoredAccount, renewalFailure };
