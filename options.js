'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const siteList = $('#siteList');
const emptyState = $('#emptyState');
const template = $('#siteRowTemplate');
let latestData = null;
let tickTimer = null;

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw new Error(response?.error || 'The extension did not respond.');
  return response.data;
}

function splitMinutes(total) {
  const minutes = Math.max(0, Math.round(Number(total) || 0));
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}

function joinMinutes(hours, minutes) {
  return Math.max(0, Math.round(Number(hours) || 0) * 60 + Math.round(Number(minutes) || 0));
}

function formatRemaining(milliseconds) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
  return `${minutes}m ${String(secs).padStart(2, '0')}s`;
}

function setStatus(element, status) {
  element.className = 'status-pill status';
  if (!status || status.phase === 'ready') {
    element.classList.add('ready');
    element.textContent = 'Ready';
  } else if (status.phase === 'explore') {
    element.classList.add('explore');
    element.dataset.until = String(status.exploreUntil || 0);
    element.textContent = `Exploring · ${formatRemaining(status.remainingMs)}`;
  } else if (status.phase === 'cooldown') {
    element.classList.add('cooldown');
    element.dataset.until = String(status.cooldownUntil || 0);
    element.textContent = `Cooldown · ${formatRemaining(status.remainingMs)}`;
  } else {
    element.classList.add('disabled');
    element.textContent = 'Disabled';
  }
}

function updateCountdowns() {
  const now = Date.now();
  document.querySelectorAll('.status[data-until]').forEach((element) => {
    const remaining = Math.max(0, Number(element.dataset.until) - now);
    if (element.classList.contains('explore')) {
      element.textContent = `Exploring · ${formatRemaining(remaining)}`;
    } else if (element.classList.contains('cooldown')) {
      element.textContent = `Cooldown · ${formatRemaining(remaining)}`;
    }
  });
}

function renderDefaults(settings) {
  const explore = splitMinutes(settings.defaultExploreMinutes);
  const cooldown = splitMinutes(settings.defaultCooldownMinutes);
  $('#defaultExploreHours').value = explore.hours;
  $('#defaultExploreMinutes').value = explore.minutes;
  $('#defaultCooldownHours').value = cooldown.hours;
  $('#defaultCooldownMinutes').value = cooldown.minutes;
}

function renderSites(data) {
  siteList.replaceChildren();
  emptyState.hidden = data.settings.sites.length > 0;

  for (const site of data.settings.sites) {
    const fragment = template.content.cloneNode(true);
    const row = $('.site-row', fragment);
    row.dataset.siteId = site.id;

    const enabled = $('.enabled', row);
    const host = $('.host', row);
    const explore = splitMinutes(site.exploreMinutes);
    const cooldown = splitMinutes(site.cooldownMinutes);

    enabled.checked = site.enabled !== false;
    host.value = site.host;
    $('.explore-hours', row).value = explore.hours;
    $('.explore-minutes', row).value = explore.minutes;
    $('.cooldown-hours', row).value = cooldown.hours;
    $('.cooldown-minutes', row).value = cooldown.minutes;
    setStatus($('.status', row), data.statuses[site.id]);

    $('.save', row).addEventListener('click', () => saveRow(row));
    $('.reset', row).addEventListener('click', () => resetRow(row));
    $('.remove', row).addEventListener('click', () => removeRow(row));
    enabled.addEventListener('change', () => saveRow(row));

    siteList.appendChild(fragment);
  }
}

async function loadData({ preserveDefaults = false } = {}) {
  latestData = await send({ type: 'getAllData' });
  if (!preserveDefaults) renderDefaults(latestData.settings);
  renderSites(latestData);
}

function showRowMessage(row, message, isError = false) {
  const element = $('.row-message', row);
  element.textContent = message;
  element.className = `row-message ${isError ? 'error' : 'success'}`;
}

async function saveRow(row) {
  const siteId = row.dataset.siteId;
  const changes = {
    enabled: $('.enabled', row).checked,
    host: $('.host', row).value,
    exploreMinutes: joinMinutes($('.explore-hours', row).value, $('.explore-minutes', row).value),
    cooldownMinutes: joinMinutes($('.cooldown-hours', row).value, $('.cooldown-minutes', row).value)
  };

  try {
    await send({ type: 'updateSite', siteId, changes });
    showRowMessage(row, 'Saved');
    await loadData({ preserveDefaults: true });
  } catch (error) {
    showRowMessage(row, error.message, true);
  }
}

async function resetRow(row) {
  try {
    await send({ type: 'resetSite', siteId: row.dataset.siteId });
    showRowMessage(row, 'Timer reset');
    await loadData({ preserveDefaults: true });
  } catch (error) {
    showRowMessage(row, error.message, true);
  }
}

async function removeRow(row) {
  const host = $('.host', row).value;
  if (!confirm(`Remove ${host} from Site Cooldown?`)) return;
  try {
    await send({ type: 'removeSite', siteId: row.dataset.siteId });
    await loadData({ preserveDefaults: true });
  } catch (error) {
    showRowMessage(row, error.message, true);
  }
}

$('#saveDefaults').addEventListener('click', async () => {
  const message = $('#defaultMessage');
  try {
    await send({
      type: 'saveDefaults',
      defaultExploreMinutes: joinMinutes($('#defaultExploreHours').value, $('#defaultExploreMinutes').value),
      defaultCooldownMinutes: joinMinutes($('#defaultCooldownHours').value, $('#defaultCooldownMinutes').value)
    });
    message.textContent = 'Saved';
    message.className = 'success';
  } catch (error) {
    message.textContent = error.message;
    message.className = 'error';
  }
});

$('#addSiteForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#siteInput');
  const message = $('#addMessage');
  message.textContent = '';
  try {
    await send({ type: 'addSite', input: input.value });
    input.value = '';
    await loadData({ preserveDefaults: true });
  } catch (error) {
    message.textContent = error.message;
  }
});

$('#refresh').addEventListener('click', () => loadData({ preserveDefaults: true }).catch(console.error));

loadData().catch((error) => {
  $('#addMessage').textContent = error.message;
});

tickTimer = setInterval(updateCountdowns, 1000);
window.addEventListener('beforeunload', () => clearInterval(tickTimer));
