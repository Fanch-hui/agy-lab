'use strict';

let googleAccounts = [];
let canImportGoogle = false;
function renderGoogleAccounts(result) {
  $('googleSection').hidden = !result.supported;
  if (!result.supported) return;
  if (result.canImport !== undefined) canImportGoogle = result.canImport;
  googleAccounts = result.accounts;
  $('googleAccounts').replaceChildren(...googleAccounts.map(account => {
    const row = document.createElement('li');
    const title = document.createElement('div');
    const name = document.createElement('div');
    title.className = 'grow';
    name.className = 'name';
    if (account.current) {
      const current = document.createElement('span');
      current.className = 'current';
      current.textContent = '当前';
      name.append(current);
    }
    name.append(document.createTextNode(account.email));
    title.append(name);
    row.append(title);
    if (!account.current) row.append(button(account.needsVerification ? '验证并切换' : '切换', () => runBusy('正在切换…', async () => {
      const result = await api.googleSwitch(account.email);
      renderGoogleAccounts(result);
      const selected = result.accounts.find(row => row.current);
      $('status').textContent = selected ? `已选择 ${selected.email}，主窗口会重新加载。` : '请在主窗口查看登录状态。';
    })));
    row.append(button('移除', () => runBusy('正在移除…', async () => {
      renderGoogleAccounts(await api.googleRemove(account.email));
      $('status').textContent = account.current
        ? `已移除 ${account.email}，主窗口已退出登录。` : `已移除 ${account.email}。`;
    }), 'quiet danger'));
    return row;
  }));
  $('googleEmpty').hidden = googleAccounts.length > 0;
  updateControls();
}
async function refreshGoogleAccounts() {
  try { renderGoogleAccounts(await api.googleAccounts()); } catch (error) { reportError(error); }
}
$('googleAdd').onclick = () => runBusy('正在准备登录…', async () => {
  const hadCurrent = googleAccounts.some(account => account.current);
  renderGoogleAccounts(await api.googleAdd());
  $('status').textContent = hadCurrent
    ? '已保留当前账号。请在主窗口登录另一个 Google 账号，回到这里就能看到它。'
    : '请在主窗口登录 Google 账号。';
});
$('googleImportOpen').onclick = () => {
  if (!canImportGoogle) {
    $('status').textContent = '此发行版未配置 RT 导入。请使用「添加 Google 账号」登录。';
    return;
  }
  $('googleImport').hidden = !$('googleImport').hidden;
  if (!$('googleImport').hidden) $('googleToken').focus();
};
$('googleImport').onsubmit = event => {
  event.preventDefault();
  const token = $('googleToken');
  void runBusy('正在向 Google 验证账号…', async () => {
    const result = await api.googleImport(token.value);
    token.value = '';
    $('googleImport').hidden = true;
    renderGoogleAccounts(result);
    $('status').textContent = result.skipped
      ? `已导入 ${result.imported} 个账号，跳过 ${result.skipped} 个已有账号。`
      : `已导入 ${result.imported} 个账号。`;
  });
};
window.addEventListener('focus', () => { if (!busy) void refreshGoogleAccounts(); });
void refreshGoogleAccounts();
