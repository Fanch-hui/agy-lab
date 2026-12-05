'use strict';

const { DIRECT, validateProxyConfig, readProxyConfig, writeProxyConfig, parseProxyUrl,
  parsePacResult, resolveEnvProxy, proxyEnvFor, applyProxyEnv, isLoopbackHost, matchesNoProxy } = require('./proxy-config.cjs');
const { setProxyResolver } = require('./proxy-transport.cjs');

const CLOUD_PROBE = 'https://daily-cloudcode-pa.googleapis.com';
let desktop;

function hasInheritedProxy() {
  return Object.keys(process.env).some(name => /^(https?|all)_proxy$/i.test(name) && process.env[name]);
}

function electronOptions(config) {
  if (config.mode !== 'custom') return { mode: config.mode };
  return { mode: 'fixed_servers', proxyRules: config.url, proxyBypassRules: '127.0.0.1;localhost;[::1];<local>' };
}

function initProxy(app, session) {
  const userData = app.getPath('userData');
  let config;
  let configError;
  try { config = readProxyConfig(userData); } catch (error) { configError = error; }
  let applying;
  let applyError;
  let busy = false;

  async function applyElectron(next) {
    if (hasInheritedProxy()) return;
    await session.defaultSession.setProxy(electronOptions(next));
  }

  function ready() {
    if (configError) return;
    applying = applyElectron(config).catch(() => { applyError = new Error('无法应用 Lab 网络代理设置。'); });
  }

  async function routeFor(target) {
    if (isLoopbackHost(target.hostname)) return DIRECT;
    if (configError) throw configError;
    if (hasInheritedProxy()) return resolveEnvProxy(target);
    if (matchesNoProxy(target, process.env.no_proxy || process.env.NO_PROXY)) return DIRECT;
    await applying;
    if (applyError) throw applyError;
    if (config.mode === 'direct') return DIRECT;
    if (config.mode === 'custom') return parseProxyUrl(config.url);
    if (!app.isReady()) throw new Error('系统代理尚未就绪。');
    // Resolve the destination without forwarding query-carried values to the PAC resolver.
    const route = await session.defaultSession.resolveProxy(target.origin).catch(() => {
      throw new Error('无法读取系统代理线路。');
    });
    return parsePacResult(route);
  }

  async function getProxyState() {
    const current = config || { mode: 'system', url: '' };
    try {
      const route = await routeFor(new URL(CLOUD_PROBE));
      return { ...current, activeSummary: route.type === 'direct' ? '当前线路：直连' : `当前线路：${route.url}` };
    } catch {
      return { ...current, activeSummary: '无法确定当前代理线路，请检查设置后重新应用。' };
    }
  }

  async function saveProxySettings(input, { restart = true } = {}) {
    if (busy) throw new Error('正在应用代理设置。');
    const next = validateProxyConfig(input);
    const previous = config;
    busy = true;
    try {
      await applying;
      await applyElectron(next);
      try {
        config = writeProxyConfig(userData, next);
      } catch (error) {
        if (previous) await applyElectron(previous);
        throw error;
      }
      configError = applyError = undefined;
      if (restart && !require('./wsl.cjs').isActive()) await require('./ls-restart.cjs').restartWith(() => {});
      return getProxyState();
    } finally {
      busy = false;
    }
  }

  setProxyResolver(routeFor);
  if (app.isReady()) ready();
  else app.once('ready', ready);
  desktop = {
    getProxyState,
    saveProxySettings,
    refreshSystemProxy: () => saveProxySettings({ mode: 'system' }),
    async languageServerProxyEnv(probeUrl = CLOUD_PROBE) {
      if (configError) throw configError;
      if (hasInheritedProxy()) return { env: {} };
      const route = await routeFor(new URL(probeUrl));
      return { env: proxyEnvFor(route) };
    },
  };
  return desktop;
}

function languageServerProxyEnv(...args) {
  if (!desktop) throw new Error('网络代理尚未初始化。');
  return desktop.languageServerProxyEnv(...args);
}

module.exports = { initProxy, applyEnv: applyProxyEnv, languageServerProxyEnv };
