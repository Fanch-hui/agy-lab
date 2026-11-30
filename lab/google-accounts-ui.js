'use strict';

let googleAccounts = [];
function renderGoogleAccounts(result) {
  $('googleSection').hidden = !result.supported;
  if (!result.supported) return;
  googleAccounts = result.accounts;
  $('googleAccounts').replaceChildren(...googleAccounts.map(account => {
    const row = document.createElement('li');
    const title = document.createElement('div');
    const name = document.createElement('div');
    title.className = 'grow';
    name.className = 'name';
    if (account.current || account.needsSignIn) {
      const status = document.createElement('span');
      status.className = 'current';
      status.textContent = account.needsSignIn ? '需重新登录' : '当前';
      name.append(status);
    }
    name.append(document.createTextNode(account.email));
    title.append(name);
    row.append(title);
    if (!account.current && !account.needsSignIn) row.append(button('切换', () => runBusy('正在切换…', async () => {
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

const backupInput = $('googleBackupText');
const backupChoice = $('googleBackupChoice');
const backupStatus = $('googleBackupStatus');
let fileContents = '';
function resetBackup() {
  fileContents = '';
  backupInput.value = '';
  backupInput.placeholder = '粘贴含 access_token 和 refresh_token 的账号 JSON';
  $('googleBackupFile').value = '';
  backupChoice.replaceChildren();
  backupChoice.hidden = true;
  backupStatus.textContent = '';
}
function showBackup(open) {
  resetBackup();
  $('googleImport').hidden = !open;
  $('googleImportOpen').setAttribute('aria-expanded', String(open));
  (open ? backupInput : $('googleImportOpen')).focus();
}
$('googleImportOpen').onclick = () => showBackup($('googleImport').hidden);
$('googleBackupCancel').onclick = () => showBackup(false);
backupInput.oninput = () => {
  fileContents = '';
  backupChoice.hidden = true;
  backupStatus.textContent = '';
  $('googleBackupFile').value = '';
};
$('googleBackupChoose').onclick = () => $('googleBackupFile').click();
$('googleBackupFile').onchange = () => runBusy('正在读取文件…', async () => {
  const file = $('googleBackupFile').files[0];
  if (!file) return;
  resetBackup();
  if (file.size > 1024 * 1024) {
    backupStatus.textContent = '请选择 1 MB 以内的账号 JSON。';
  } else {
    fileContents = await file.text();
    backupInput.placeholder = file.name;
  }
  $('status').textContent = '';
});
$('googleBackupSubmit').onclick = () => runBusy('正在读取账号备份…', async () => {
  const text = fileContents || backupInput.value;
  try {
    if (backupChoice.hidden) {
      const rows = await api.googleBackupPreview(text);
      if (!rows.some(row => row.label)) throw new Error(rows[0].error);
      if (rows.length > 1) {
        backupChoice.replaceChildren(...rows.map((row, index) => {
          const option = new Option(row.label || `第 ${index + 1} 项：${row.error}`, String(index));
          option.disabled = !row.label;
          return option;
        }));
        backupChoice.selectedIndex = rows.findIndex(row => row.label);
        backupChoice.hidden = false;
        backupStatus.textContent = '选择要向 Google 验证并导入的账号。';
        return;
      }
    }
    backupStatus.textContent = '正在向 Google 验证账号…';
    const result = await api.googleBackupRestore(text, backupChoice.hidden ? 0 : Number(backupChoice.value));
    const message = result.current ? `${result.email} 已是当前账号。` : `已导入 ${result.email}，点账号旁的「切换」即可使用。`;
    if (backupChoice.hidden) {
      showBackup(false);
    } else {
      backupChoice.selectedOptions[0].disabled = true;
      const next = Array.from(backupChoice.options).find(option => !option.disabled);
      if (next) backupChoice.value = next.value;
      else showBackup(false);
    }
    await refreshGoogleAccounts();
    backupStatus.textContent = message;
    $('status').textContent = message;
  } catch (error) {
    reportError(error);
    backupStatus.textContent = $('status').textContent;
  } finally {
    if (!$('googleImport').hidden) $('status').textContent = '';
  }
});
window.addEventListener('focus', () => { if (!busy) void refreshGoogleAccounts(); });
void refreshGoogleAccounts();
