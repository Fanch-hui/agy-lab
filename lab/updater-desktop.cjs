'use strict';

const fs = require('node:fs');
const path = require('node:path');

const {
  downloadVerifiedFile,
  evaluateDesktopUpdate,
  fetchLatestRelease,
} = require('./update-core.cjs');
const {
  DISPLAY_NAME,
  canWriteTarget,
  detectTargetPath,
  ensurePython,
  extractZipSafely,
  findCachedLinuxServer,
  findLocalSource,
  fingerprintOfficialSource,
  inspectOfficialSource,
  launchOfficialSource,
  readBuildInfo,
  readUpdaterPrefs,
  writeUpdaterPrefs,
} = require('./updater-source.cjs');
const {
  OFFICIAL_WATCH_INTERVAL_MS,
  OFFICIAL_WATCH_SETTLE_CHECKS,
  OFFICIAL_WATCH_TIMEOUT_MS,
  createOfficialSourceWatcher,
} = require('./updater-watch.cjs');
const {
  cleanupStaleStaging,
  consumeSwapResult,
  createElectronFetch,
  launchSwapHelper,
  prepareSwapPlan,
  removeIfExists,
  resolveProxyEnv,
  runUpdateBuild,
  stageSwapHelper,
  updaterDir,
  wrapGoogleOAuthForBuild,
} = require('./updater-swap.cjs');
const {
  UpdateState,
  createNativeDialogs,
  displayTargetVersion,
  menuLabelFor,
} = require('./updater-ui.cjs');

const INITIAL_CHECK_DELAY_MS = 10000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const MENU_ITEM_ID = 'agy-lab-check-for-updates';

function createDesktopUpdater(deps) {
  const {
    labDir = __dirname,
    platform = process.platform,
    getUserData,
    getAppPath,
    getExecPath = () => process.execPath,
    getAppVersion = () => '0.0.0',
    quitApp,
    prepareQuit = () => {},
    fetchImpl,
    resolveProxy,
    syncMenu = () => {},
    dialogs,
    allowLoopback = false,
    manifestUrl,
    apiUrl,
    releasesListUrl,
    initialDelayMs = INITIAL_CHECK_DELAY_MS,
    checkIntervalMs = CHECK_INTERVAL_MS,
    buildRunner = runUpdateBuild,
    pythonEnsurer = ensurePython,
    zipExtractor = extractZipSafely,
    sourceFinder = findLocalSource,
    sourceInspector = inspectOfficialSource,
    sourceFingerprint = fingerprintOfficialSource,
    officialLauncher = launchOfficialSource,
    watchIntervalMs = OFFICIAL_WATCH_INTERVAL_MS,
    watchTimeoutMs = OFFICIAL_WATCH_TIMEOUT_MS,
    watchSettleChecks = OFFICIAL_WATCH_SETTLE_CHECKS,
    targetDetector = detectTargetPath,
    targetWriteCheck = canWriteTarget,
    swapLauncher = launchSwapHelper,
  } = deps;

  let hostBroadcast = () => {};
  let hostGetLastState = () => ({ type: UpdateState.Idle });
  let initialized = false;
  let headlessMode = false;
  let periodicTimer = null;
  let checkPromise = null;
  let busyPromise = null;
  let activeController = null;
  let latestEvaluation = null;
  let readyBuild = null;
  let installingUpdate = false;

  const cacheDirectory = () => path.join(getUserData(), 'updater-cache');
  const officialWatcher = createOfficialSourceWatcher({
    platform,
    sourceInspector,
    sourceFinder,
    sourceFingerprint,
    getSavedSourcePath: () => readUpdaterPrefs(getUserData()).sourcePath,
    intervalMs: watchIntervalMs,
    timeoutMs: watchTimeoutMs,
    settleChecks: watchSettleChecks,
  });
  const syncMenuState = (state = hostGetLastState()) => {
    const watch = officialWatcher.getState();
    syncMenu(menuLabelFor(state, { waitingTargetAg: watch?.targetAg || null }));
  };
  const emitState = state => {
    hostBroadcast(state);
    syncMenuState(state);
  };

  function evaluateWithSource(release, localSource) {
    const buildInfo = readBuildInfo(labDir);
    const hasCachedLinuxServer = Boolean(localSource && findCachedLinuxServer(cacheDirectory(), localSource.version));
    const hasLocalGoogleOAuth = fs.existsSync(path.join(labDir, 'google-oauth-client.json'));
    const evaluation = evaluateDesktopUpdate({
      buildInfo, release, localSource, hasCachedLinuxServer, hasLocalGoogleOAuth,
    });
    return { ...evaluation, buildInfo, localSource };
  }

  async function launchOfficialWithFeedback(sourcePath) {
    try {
      await officialLauncher(sourcePath, platform);
      return true;
    } catch (error) {
      console.error('[agy-lab:updater] 无法打开原版 Antigravity:', error.message);
      if (!headlessMode) {
        await dialogs.showWarning('无法打开原版 Antigravity', '请手动打开原版 Antigravity 完成更新。', error.message);
      }
      return false;
    }
  }

  async function handleWaitingPrompt() {
    const watch = officialWatcher.getState();
    if (!watch || headlessMode) return;
    const action = await dialogs.promptWaitingOfficialUpdate(watch);
    if (action === 'relaunch') {
      await launchOfficialWithFeedback(watch.sourcePath);
    } else if (action === 'stop') {
      officialWatcher.stop();
      syncMenuState();
    }
  }

  async function resolveValidTarget(release) {
    const target = targetDetector({ platform, appPath: getAppPath(), execPath: getExecPath() });
    if (!target) {
      await dialogs.showManualRequired(release, '无法识别当前 Antigravity Lab 的安装位置，请从发布页手动更新。');
      return null;
    }
    if (target.translocated) {
      await dialogs.showWarning('无法在临时位置更新', '请先将 Antigravity Lab.app 移动到「应用程序」目录后再更新。');
      return null;
    }
    return target;
  }

  async function reportUnavailableEvaluation(evaluation) {
    emitState({ type: UpdateState.Idle });
    if (evaluation.status === 'source-unsupported') {
      await dialogs.showSourceUnsupported(evaluation);
    } else if (evaluation.status === 'manual-required' || evaluation.status === 'asset-missing') {
      await dialogs.showManualRequired(evaluation.release);
    }
  }

  async function handleOfficialUpgraded(inspected, prevEvaluation) {
    if (headlessMode || busyPromise || readyBuild) {
      syncMenuState();
      return;
    }
    const refreshed = evaluateWithSource(prevEvaluation.release, inspected);
    latestEvaluation = refreshed;
    if (refreshed.status === 'update-available') {
      emitState({
        type: UpdateState.Downloaded,
        update: { version: displayTargetVersion(refreshed, { includeOfficialUpgrade: true }) },
      });
      await applyUpdate({ skipConfirm: true });
      return;
    }
    await reportUnavailableEvaluation(refreshed);
  }

  async function startOfficialUpgradeFlow(evaluation) {
    if (!await resolveValidTarget(evaluation.release)) return false;
    if (!await launchOfficialWithFeedback(evaluation.localSource.path)) return false;
    officialWatcher.start({
      sourcePath: evaluation.localSource.path,
      initialVersion: evaluation.localSource.version,
      targetAg: evaluation.latestSupportedAg,
      evaluation,
      onDetected: handleOfficialUpgraded,
      onTimeout: () => syncMenuState(),
    });
    syncMenuState();
    return true;
  }

  async function performCheck({ isManual = false } = {}) {
    if (readyBuild) {
      if (isManual && !headlessMode && await dialogs.promptReadyRestart(readyBuild.displayVersion)) {
        await quitAndInstall();
      }
      return latestEvaluation;
    }
    if (busyPromise) {
      if (isManual && !headlessMode && await dialogs.promptCancelInProgress(hostGetLastState())) {
        activeController?.abort();
      }
      return latestEvaluation;
    }
    if (officialWatcher.isActive()) {
      if (!isManual) return latestEvaluation;
      const { detected } = await officialWatcher.checkNow();
      if (!detected && officialWatcher.isActive()) await handleWaitingPrompt();
      return latestEvaluation;
    }
    if (checkPromise) {
      await checkPromise;
      if (isManual) return performCheck({ isManual: true });
      return latestEvaluation;
    }
    const run = runCheck({ isManual });
    checkPromise = run;
    try {
      return await run;
    } finally {
      if (checkPromise === run) checkPromise = null;
    }
  }

  async function runCheck({ isManual, allowSourcePickRetry = true }) {
    const userData = getUserData();
    const prefs = readUpdaterPrefs(userData);
    const prev = hostGetLastState();
    emitState({ type: UpdateState.CheckingForUpdates });
    try {
      const includePrerelease = process.env.AGY_LAB_UPDATE_PRERELEASE === '1' || Boolean(prefs.includePrerelease);
      const release = await fetchLatestRelease({
        fetchImpl, manifestUrl, apiUrl, releasesListUrl, includePrerelease, allowLoopback,
      });
      const localSource = await sourceFinder({ savedSourcePath: prefs.sourcePath, platform });
      const evaluation = evaluateWithSource(release, localSource);
      latestEvaluation = evaluation;

      if (evaluation.status === 'update-available') {
        emitState({
          type: UpdateState.Downloaded,
          update: { version: displayTargetVersion(evaluation, { includeOfficialUpgrade: true }) },
        });
        if (isManual) await applyUpdate();
        return latestEvaluation;
      }

      emitState({ type: UpdateState.Idle });
      if (!isManual || headlessMode) return latestEvaluation;
      if (evaluation.status === 'up-to-date') {
        if (evaluation.officialUpdateAvailable && localSource?.path) {
          const choice = await dialogs.promptOfficialUpgrade(evaluation);
          if (choice === 'launch-official') await startOfficialUpgradeFlow(evaluation);
        } else {
          await dialogs.showUpToDate(evaluation.buildInfo);
        }
      } else if (evaluation.status === 'source-missing') {
        if (await dialogs.promptSourceMissing(release)) {
          const picked = await dialogs.pickOfficialSource(platform);
          if (picked) {
            const inspected = await sourceInspector(picked, platform);
            if (!inspected) await dialogs.showInvalidSource();
            else {
              writeUpdaterPrefs(userData, { sourcePath: inspected.path });
              if (allowSourcePickRetry) {
                return runCheck({ isManual: true, allowSourcePickRetry: false });
              }
            }
          }
        }
      } else if (evaluation.status === 'source-unsupported') {
        await dialogs.showSourceUnsupported(evaluation);
      } else if (evaluation.status === 'manual-required' || evaluation.status === 'asset-missing') {
        await dialogs.showManualRequired(release);
      }
      return latestEvaluation;
    } catch (error) {
      console.error('[agy-lab:updater] 检查更新失败:', error.message);
      emitState(prev?.type === UpdateState.Downloaded ? prev : { type: UpdateState.Idle });
      if (isManual && !headlessMode) await dialogs.showCheckError(error.message);
      return null;
    }
  }

  async function applyUpdate({ forceEnglish = false, skipConfirm = false } = {}) {
    if (headlessMode) return;
    if (readyBuild) {
      if (await dialogs.promptReadyRestart(readyBuild.displayVersion)) await quitAndInstall();
      return;
    }
    if (busyPromise) {
      if (await dialogs.promptCancelInProgress(hostGetLastState())) activeController?.abort();
      return;
    }
    if (officialWatcher.isActive()) {
      await performCheck({ isManual: true });
      return;
    }
    if (!latestEvaluation || latestEvaluation.status !== 'update-available') {
      await performCheck({ isManual: true });
      return;
    }

    if (!forceEnglish && !skipConfirm && latestEvaluation.officialUpdateAvailable) {
      const prefs = readUpdaterPrefs(getUserData());
      const freshSource = await sourceFinder({ savedSourcePath: prefs.sourcePath, platform });
      if (freshSource && freshSource.version !== latestEvaluation.localSource?.version) {
        latestEvaluation = evaluateWithSource(latestEvaluation.release, freshSource);
        if (latestEvaluation.status !== 'update-available') {
          await reportUnavailableEvaluation(latestEvaluation);
          return;
        }
        emitState({
          type: UpdateState.Downloaded,
          update: { version: displayTargetVersion(latestEvaluation, { includeOfficialUpgrade: true }) },
        });
      }
    }

    const evaluation = latestEvaluation;
    const { buildInfo, localSource, release } = evaluation;
    const target = await resolveValidTarget(release);
    if (!target) return;

    let confirmed = Boolean(forceEnglish || skipConfirm);
    if (!forceEnglish && evaluation.officialUpdateAvailable) {
      if (!skipConfirm || !evaluation.canUpdateLabOnly) {
        const choice = await dialogs.promptOfficialUpgrade(evaluation);
        if (choice === 'launch-official') {
          await startOfficialUpgradeFlow(evaluation);
          return;
        }
        if (choice !== 'lab-only' || !evaluation.canUpdateLabOnly) return;
        confirmed = true;
      }
    }

    if (evaluation.sourceSupported === false) {
      return;
    }
    if (evaluation.sshServerMismatch) {
      await dialogs.showManualRequired(
        release,
        `当前发布包内置的 Linux 语言服务为 ${release.sshServerVersion}，与本机原版 ${evaluation.targetAg} 不匹配。请先更新原版 Antigravity，或前往发布页手动安装。`,
      );
      return;
    }

    let useZh = forceEnglish ? false : Boolean(buildInfo.zh);
    let usePowertools = forceEnglish ? false : (!useZh && Boolean(buildInfo.powertools));
    if (!forceEnglish) {
      if (evaluation.zhIncompatible) {
        if (!await dialogs.promptZhIncompatible(evaluation)) return;
        useZh = false;
      } else if (evaluation.powertoolsIncompatible) {
        if (!await dialogs.promptPowertoolsIncompatible(evaluation)) return;
        usePowertools = false;
      } else if (!confirmed && !await dialogs.promptConfirmUpdate(evaluation)) {
        return;
      }
    }

    let result;
    busyPromise = runDownloadAndBuild({ evaluation, target, localSource, buildInfo, useZh, usePowertools });
    try {
      result = await busyPromise;
    } finally {
      busyPromise = null;
    }
    if (result?.retryEnglish) {
      await applyUpdate({ forceEnglish: true });
    }
  }

  async function runDownloadAndBuild({ evaluation, target, localSource, buildInfo, useZh, usePowertools }) {
    const userData = getUserData();
    const workBase = path.join(updaterDir(userData), 'work');
    const cacheDir = cacheDirectory();
    const logPath = path.join(updaterDir(userData), 'build.log');
    fs.mkdirSync(workBase, { recursive: true, mode: 0o700 });
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

    const controller = new AbortController();
    activeController = controller;
    const workDir = fs.mkdtempSync(path.join(workBase, `v${evaluation.targetLab}-`));
    const logStream = fs.createWriteStream(logPath, { flags: 'w', mode: 0o600 });
    const writableTarget = targetWriteCheck(target.path);
    const stagingParent = writableTarget ? path.dirname(target.path) : path.join(updaterDir(userData), 'manual-staged');
    fs.mkdirSync(stagingParent, { recursive: true });
    const stagingRoot = fs.mkdtempSync(path.join(stagingParent, '.agy-lab-staging-'));
    const stagedPath = path.join(stagingRoot, DISPLAY_NAME + (platform === 'darwin' ? '.app' : ''));
    const versionLabel = displayTargetVersion(evaluation);
    let retryEnglish = false;

    try {
      emitState({ type: UpdateState.Downloading, update: { version: versionLabel } });
      const zipPath = path.join(workDir, evaluation.asset.name);
      await downloadVerifiedFile(evaluation.asset.url, zipPath, {
        expectedSha256: evaluation.asset.sha256,
        fetchImpl,
        signal: controller.signal,
        allowLoopback,
      });

      emitState({ type: UpdateState.Updating, update: { version: versionLabel } });
      const pythonCmd = await pythonEnsurer({ cacheDir, platform, fetchImpl, signal: controller.signal, allowLoopback });
      const extracted = await zipExtractor(pythonCmd, zipPath, path.join(workDir, 'src'));
      const buildScript = path.join(extracted, 'scripts', 'update_build.py');
      if (!fs.existsSync(buildScript)) {
        throw new Error('下载的更新包缺少 scripts/update_build.py，请从 GitHub Release 手动更新。');
      }

      const proxyEnv = await resolveProxyEnv(resolveProxy, ['https://github.com', 'https://registry.npmjs.org', 'https://nodejs.org']);
      const oauthTempFile = buildInfo.googleImport ? wrapGoogleOAuthForBuild(labDir, workDir) : null;
      const buildEnv = {
        ...process.env,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        ...proxyEnv,
        ...(oauthTempFile ? { AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE: oauthTempFile } : {}),
      };
      const buildArgs = [
        '--source', localSource.path,
        '--cache-dir', cacheDir,
        '--output-staged', stagedPath,
        useZh ? '--zh' : '--no-zh',
        usePowertools ? '--powertools' : '--no-powertools',
        buildInfo.ssh ? '--ssh' : '--no-ssh',
        '--json-progress',
      ];
      await buildRunner(pythonCmd, buildScript, buildArgs, buildEnv, logStream, { signal: controller.signal });

      if (!writableTarget) {
        emitState({ type: UpdateState.Idle });
        await dialogs.showManualStaged(versionLabel, target.path, stagedPath);
        return;
      }

      readyBuild = {
        targetPath: target.path,
        relaunchPath: target.relaunch,
        stagedPath,
        stagingRoot,
        pythonCmd,
        fromVersion: evaluation.currentLab,
        toVersion: evaluation.targetLab,
        displayVersion: versionLabel,
      };
      emitState({ type: UpdateState.Ready, update: { version: versionLabel } });
    } catch (error) {
      removeIfExists(stagingRoot);
      emitState({
        type: UpdateState.Downloaded,
        update: { version: displayTargetVersion(evaluation, { includeOfficialUpgrade: true }) },
      });
      if (controller.signal.aborted) return;
      if (useZh && /not compatible with the Chinese UI/i.test(error.message)) {
        retryEnglish = await dialogs.promptZhIncompatible(evaluation);
      } else if (usePowertools && /not compatible with Agy Powertools/i.test(error.message)) {
        retryEnglish = await dialogs.promptPowertoolsIncompatible(evaluation);
      } else {
        console.error('[agy-lab:updater] 更新失败:', error.message);
        if (!headlessMode) await dialogs.showBuildError(error.message, logPath);
      }
    } finally {
      activeController = null;
      logStream.end();
      removeIfExists(workDir);
    }
    return { retryEnglish };
  }

  async function quitAndInstall() {
    if (headlessMode || !readyBuild || installingUpdate) return;
    installingUpdate = true;
    const planInput = readyBuild;
    try {
      const userData = getUserData();
      const helperPath = stageSwapHelper(userData, path.join(labDir, 'updater-swap.py'));
      const { planPath, logPath } = prepareSwapPlan({
        userData,
        targetPath: planInput.targetPath,
        stagedPath: planInput.stagedPath,
        stagingRoot: planInput.stagingRoot,
        relaunchPath: planInput.relaunchPath,
        fromVersion: planInput.fromVersion,
        toVersion: planInput.toVersion,
        platform,
      });
      try { prepareQuit(); } catch { /* ignore */ }
      await swapLauncher({
        pythonCmd: planInput.pythonCmd,
        helperPath,
        planPath,
        workDir: updaterDir(userData),
        logPath,
      });
      quitApp();
    } catch (error) {
      installingUpdate = false;
      console.error('[agy-lab:updater] 无法启动替换助手:', error.message);
      await dialogs.showWarning('重启更新失败', '无法启动更新替换进程', error.message);
    }
  }

  function startPeriodicChecks() {
    if (periodicTimer) return;
    void performCheck({ isManual: false });
    periodicTimer = setInterval(() => void performCheck({ isManual: false }), checkIntervalMs);
    periodicTimer.unref?.();
  }

  function stopPeriodicChecks() {
    if (!periodicTimer) return;
    clearInterval(periodicTimer);
    periodicTimer = null;
  }

  function stopOfficialWatch() {
    officialWatcher.stop();
    syncMenuState();
  }

  function dispose() {
    stopPeriodicChecks();
    officialWatcher.stop();
  }

  function reportPreviousSwapResult() {
    const userData = getUserData();
    const target = targetDetector({ platform, appPath: getAppPath(), execPath: getExecPath() });
    if (target && !target.translocated) cleanupStaleStaging(path.dirname(target.path));
    const previous = consumeSwapResult(userData);
    if (previous && previous.status !== 'succeeded' && !headlessMode) {
      void dialogs.showPreviousSwapFailure(previous);
    }
  }

  function initAutoUpdater(isHeadless, settingsService, hooks = {}) {
    headlessMode = Boolean(isHeadless);
    if (typeof hooks.broadcastState === 'function') hostBroadcast = hooks.broadcastState;
    if (typeof hooks.getLastState === 'function') hostGetLastState = hooks.getLastState;
    if (initialized) return;
    initialized = true;
    if (headlessMode) return;
    reportPreviousSwapResult();

    const timer = setTimeout(async () => {
      try {
        const enabled = settingsService?.getSetting
          ? await settingsService.getSetting('autoCheckForUpdates')
          : true;
        if (enabled !== false) startPeriodicChecks();
      } catch {
        startPeriodicChecks();
      }
    }, initialDelayMs);
    timer.unref?.();

    settingsService?.onSettingChanged?.('autoCheckForUpdates', enabled => {
      if (enabled) startPeriodicChecks();
      else stopPeriodicChecks();
    });
  }

  function checkForUpdates(isManual = false) {
    if (headlessMode) return;
    return performCheck({ isManual: Boolean(isManual) });
  }

  function handleMenuClick() {
    if (readyBuild) return void quitAndInstall();
    if (busyPromise) {
      return void dialogs.promptCancelInProgress(hostGetLastState()).then(cancel => {
        if (cancel) activeController?.abort();
      });
    }
    if (officialWatcher.isActive()) return void performCheck({ isManual: true });
    if (latestEvaluation?.status === 'update-available') return void applyUpdate();
    return void performCheck({ isManual: true });
  }

  function getHostUpdateStatus() {
    const buildInfo = readBuildInfo(labDir);
    const currentVersion = buildInfo.labVersion || getAppVersion();
    const state = hostGetLastState();
    const pending = state?.type === UpdateState.Downloaded
      || state?.type === UpdateState.Downloading
      || state?.type === UpdateState.Updating
      || state?.type === UpdateState.Ready;
    const knownVersion = state?.update?.version;
    return {
      currentVersion,
      latestVersion: pending && knownVersion ? knownVersion : currentVersion,
      updateAvailable: Boolean(pending && knownVersion),
    };
  }

  function applyHostUpdate() {
    if (officialWatcher.isActive()) {
      void performCheck({ isManual: true });
      return true;
    }
    const state = hostGetLastState();
    if (state?.type === UpdateState.Ready) {
      void quitAndInstall();
      return true;
    }
    if (state?.type === UpdateState.Downloaded) {
      void applyUpdate();
      return true;
    }
    if (state?.type === UpdateState.Downloading || state?.type === UpdateState.Updating
        || state?.type === UpdateState.CheckingForUpdates) {
      return true;
    }
    checkForUpdates(false);
    return true;
  }

  return {
    applyHostUpdate,
    applyUpdate,
    checkForUpdates,
    dispose,
    getHostUpdateStatus,
    handleMenuClick,
    initAutoUpdater,
    quitAndInstall,
    stopOfficialWatch,
    stopPeriodicChecks,
  };
}

let desktopSingleton;
function getDesktopSingleton() {
  if (desktopSingleton) return desktopSingleton;
  const { app, dialog, Menu, net, session, shell } = require('electron');
  const getParentWindow = () => {
    try {
      const { getFocusedHubWindow, getHubWindows } = require('../utils');
      return getFocusedHubWindow?.() ?? getHubWindows?.()?.[0];
    } catch {
      return undefined;
    }
  };
  desktopSingleton = createDesktopUpdater({
    getUserData: () => app.getPath('userData'),
    getAppPath: () => app.getAppPath(),
    getAppVersion: () => app.getVersion(),
    quitApp: () => app.quit(),
    prepareQuit: () => {
      try {
        require('../utils').setShowQuitConfirmation?.(false);
      } catch { /* ignore */ }
    },
    fetchImpl: createElectronFetch(net),
    resolveProxy: url => session.defaultSession.resolveProxy(url),
    syncMenu: ({ label, enabled }) => {
      try {
        const item = Menu.getApplicationMenu()?.getMenuItemById(MENU_ITEM_ID);
        if (item) {
          item.label = label;
          item.enabled = enabled;
        }
      } catch { /* ignore */ }
    },
    dialogs: createNativeDialogs({ dialog, shell, getParentWindow }),
  });
  app.once('will-quit', () => desktopSingleton.dispose());
  return desktopSingleton;
}

module.exports = {
  MENU_ITEM_ID,
  UpdateState,
  createDesktopUpdater,
  initAutoUpdater: (...args) => getDesktopSingleton().initAutoUpdater(...args),
  checkForUpdates: (...args) => getDesktopSingleton().checkForUpdates(...args),
  applyUpdate: (...args) => getDesktopSingleton().applyUpdate(...args),
  quitAndInstall: (...args) => getDesktopSingleton().quitAndInstall(...args),
  getHostUpdateStatus: (...args) => getDesktopSingleton().getHostUpdateStatus(...args),
  applyHostUpdate: (...args) => getDesktopSingleton().applyHostUpdate(...args),
  handleMenuClick: (...args) => getDesktopSingleton().handleMenuClick(...args),
};
