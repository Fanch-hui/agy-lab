'use strict';

const mcpText = $('mcpImportText');
const mcpRows = $('mcpImportRows');
const mcpStatus = $('mcpImportStatus');
const mcpSelection = () => Array.from(mcpRows.querySelectorAll('input:checked:not(:disabled)'), box => box.value);
const updateMcpApply = () => { $('mcpImportApply').disabled = !mcpSelection().length; };

function showMcpImport(show) {
  $('mcpImport').hidden = !show;
  $('mcpImportOpen').setAttribute('aria-expanded', String(show));
  if (show) return mcpText.focus();
  mcpText.value = '';
  mcpRows.replaceChildren();
  updateMcpApply();
  $('mcpImportOpen').focus();
}

function mcpRow({ name, transport, blockedReason, existsInLab, defaultSelected }) {
  const row = document.createElement('label');
  row.className = 'import-row';
  const choice = document.createElement('input');
  choice.type = 'checkbox';
  choice.disabled = Boolean(blockedReason || existsInLab);
  choice.value = name || '';
  choice.checked = !choice.disabled && defaultSelected;
  const label = document.createElement('span');
  label.className = 'grow';
  label.textContent = name || '无法导入的服务';
  const state = document.createElement('span');
  state.className = 'state';
  state.textContent = blockedReason || (existsInLab ? '已有' : transport);
  row.append(choice, label, state);
  return row;
}

function previewMcpImport() {
  mcpRows.replaceChildren();
  updateMcpApply();
  return runBusy('正在读取配置…', async () => {
    const { servers } = await api.mcpImportPreview(mcpText.value);
    mcpRows.replaceChildren(...servers.map(mcpRow));
    updateMcpApply();
    mcpStatus.textContent = '只导入你信任的 MCP 服务。';
  }, mcpStatus);
}

$('mcpConfigDir').onclick = () => runBusy('正在打开…', async () => {
  await api.openLabConfigDir();
  mcpStatus.textContent = '';
}, mcpStatus);
$('mcpImportOpen').onclick = () => showMcpImport($('mcpImport').hidden);
$('mcpImportClose').onclick = () => showMcpImport(false);
$('mcpImportChoose').onclick = () => $('mcpImportFile').click();
$('mcpImportPreview').onclick = previewMcpImport;
mcpText.oninput = () => { mcpRows.replaceChildren(); updateMcpApply(); mcpStatus.textContent = ''; };
mcpRows.onchange = updateMcpApply;
$('mcpImportFile').onchange = async event => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  try {
    if (file.size > 1024 * 1024) throw new Error('MCP 配置须小于 1 MB。');
    mcpText.value = await file.text();
    await previewMcpImport();
  } catch (error) { mcpStatus.textContent = cleanError(error); }
};
$('mcpImportApply').onclick = () => runBusy('正在导入…', async () => {
  const { imported } = await api.mcpImportApply(mcpText.value, mcpSelection());
  showMcpImport(false);
  mcpStatus.textContent = `已向本机工作区导入 ${imported.length} 个 MCP 服务。`;
}, mcpStatus);
