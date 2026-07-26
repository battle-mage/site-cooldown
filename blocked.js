'use strict';

const siteId = new URL(location.href).searchParams.get('siteId');
let status = null;
let refreshTimer = null;
let tickTimer = null;

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw new Error(response?.error || 'The extension did not respond.');
  return response.data;
}

function formatClock(milliseconds) {
  const total = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function render() {
  if (!status?.tracked) return;
  const title = document.querySelector('#title');
  const description = document.querySelector('#description');
  const countdown = document.querySelector('#countdown');
  const continueButton = document.querySelector('#continue');

  title.textContent = status.site.host;
  if (status.phase === 'cooldown') {
    const remaining = Math.max(0, status.cooldownUntil - Date.now());
    description.textContent = 'Your exploration window ended. This website can be opened again after the cooldown.';
    countdown.textContent = formatClock(remaining);
    continueButton.disabled = true;
  } else {
    description.textContent = 'The cooldown has finished. Opening the website starts a new exploration window.';
    countdown.textContent = 'READY';
    continueButton.disabled = false;
  }
}

async function refresh() {
  if (!siteId) throw new Error('The block page has no website identifier.');
  status = await send({ type: 'getStatusBySiteId', siteId });
  if (!status.tracked) {
    document.querySelector('#description').textContent = 'This website is no longer configured.';
    document.querySelector('#countdown').textContent = 'READY';
    document.querySelector('#continue').disabled = false;
    return;
  }
  render();
}

document.querySelector('#continue').addEventListener('click', () => {
  if (!status || status.phase === 'cooldown') return;
  location.href = status.attemptedUrl || `https://${status.site.host}/`;
});

document.querySelector('#settings').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

refresh().catch((error) => {
  document.querySelector('#error').textContent = error.message;
});
tickTimer = setInterval(render, 1000);
refreshTimer = setInterval(() => refresh().catch(console.error), 5000);
window.addEventListener('beforeunload', () => {
  clearInterval(tickTimer);
  clearInterval(refreshTimer);
});
