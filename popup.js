'use strict';

let currentTab = null;
let currentStatus = null;
let countdownTimer = null;

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw new Error(response?.error || 'The extension did not respond.');
  return response.data;
}

function formatRemaining(milliseconds) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  return `${hours ? `${hours}h ` : ''}${String(minutes).padStart(hours ? 2 : 1, '0')}m ${String(secs).padStart(2, '0')}s`;
}

function setPill(phase, text) {
  const pill = document.querySelector('#status');
  pill.className = `status-pill ${phase}`;
  pill.textContent = text;
}

function render() {
  const details = document.querySelector('#details');
  const add = document.querySelector('#addCurrent');
  const reset = document.querySelector('#reset');

  if (!currentStatus?.tracked) {
    setPill('ready', 'Not listed');
    const explore = currentStatus.defaults?.exploreMinutes ?? 10;
    const cooldown = currentStatus.defaults?.cooldownMinutes ?? 180;
    details.textContent = `Add this hostname to apply the default ${explore}-minute exploration and ${cooldown}-minute cooldown cycle.`;
    add.hidden = !currentTab?.url?.startsWith('http');
    reset.hidden = true;
    return;
  }

  add.hidden = true;
  reset.hidden = false;
  const now = Date.now();
  if (currentStatus.phase === 'explore') {
    const remaining = Math.max(0, currentStatus.exploreUntil - now);
    setPill('explore', 'Exploring');
    details.textContent = `${formatRemaining(remaining)} left before ${currentStatus.site.host} enters cooldown.`;
  } else if (currentStatus.phase === 'cooldown') {
    const remaining = Math.max(0, currentStatus.cooldownUntil - now);
    setPill('cooldown', 'Cooldown');
    details.textContent = `${formatRemaining(remaining)} until ${currentStatus.site.host} can be opened again.`;
  } else {
    setPill('ready', 'Ready');
    details.textContent = `Opening ${currentStatus.site.host} starts a ${currentStatus.site.exploreMinutes}-minute exploration window.`;
  }
}

async function load() {
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let siteId = null;
  if (currentTab?.url?.startsWith(chrome.runtime.getURL('blocked.html'))) {
    siteId = new URL(currentTab.url).searchParams.get('siteId');
  }

  if (siteId) {
    currentStatus = await send({ type: 'getStatusBySiteId', siteId });
    document.querySelector('#host').textContent = currentStatus.site?.host || 'Blocked website';
  } else {
    currentStatus = await send({ type: 'getStatusForUrl', url: currentTab?.url || '' });
    try {
      document.querySelector('#host').textContent = new URL(currentTab.url).hostname;
    } catch {
      document.querySelector('#host').textContent = 'This page cannot be tracked';
    }
  }
  render();
}

document.querySelector('#addCurrent').addEventListener('click', async () => {
  try {
    const site = await send({ type: 'addSite', input: currentTab.url });
    await send({ type: 'beginForUrl', url: currentTab.url });
    currentStatus = await send({ type: 'getStatusBySiteId', siteId: site.id });
    document.querySelector('#host').textContent = site.host;
    render();
  } catch (error) {
    document.querySelector('#error').textContent = error.message;
  }
});

document.querySelector('#reset').addEventListener('click', async () => {
  try {
    await send({ type: 'resetSite', siteId: currentStatus.site.id });
    currentStatus = await send({ type: 'getStatusBySiteId', siteId: currentStatus.site.id });
    render();
  } catch (error) {
    document.querySelector('#error').textContent = error.message;
  }
});

document.querySelector('#settings').addEventListener('click', async () => {
  await send({ type: 'openOptions' });
  window.close();
});

load().catch((error) => {
  document.querySelector('#error').textContent = error.message;
});
countdownTimer = setInterval(render, 1000);
window.addEventListener('unload', () => clearInterval(countdownTimer));
