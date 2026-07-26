'use strict';

const SETTINGS_KEY = 'settings';
const STATES_KEY = 'siteStates';
const ATTEMPTS_KEY = 'blockedAttempts';

const DEFAULT_SETTINGS = Object.freeze({
  defaultExploreMinutes: 10,
  defaultCooldownMinutes: 180,
  nextRuleId: 1,
  sites: []
});

const EXPLORE_ALARM_PREFIX = 'explore-expire:';
const COOLDOWN_ALARM_PREFIX = 'cooldown-expire:';
const MAINTENANCE_ALARM = 'maintenance';
const MINUTE_MS = 60_000;

let operationQueue = Promise.resolve();

function serialise(operation) {
  const result = operationQueue.then(operation, operation);
  operationQueue = result.catch(() => undefined);
  return result;
}

function cloneDefaultSettings() {
  return {
    defaultExploreMinutes: DEFAULT_SETTINGS.defaultExploreMinutes,
    defaultCooldownMinutes: DEFAULT_SETTINGS.defaultCooldownMinutes,
    nextRuleId: DEFAULT_SETTINGS.nextRuleId,
    sites: []
  };
}

function safeInteger(value, fallback, minimum = 0, maximum = 525_600) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(numeric)));
}

function normaliseHost(input) {
  let value = String(input ?? '').trim().toLowerCase();
  if (!value) throw new Error('Enter a website hostname or URL.');

  value = value.replace(/^\*\./, '');
  let parsed;
  try {
    parsed = new URL(value.includes('://') ? value : `https://${value}`);
  } catch {
    throw new Error('The website address is not valid.');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only HTTP and HTTPS websites are supported.');
  }

  let host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('www.')) host = host.slice(4);
  if (!host) throw new Error('The website hostname is empty.');
  return host;
}

function isHttpUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function hostMatches(ruleHost, candidateHost) {
  const host = candidateHost.toLowerCase().replace(/\.$/, '');
  return host === ruleHost || host.endsWith(`.${ruleHost}`);
}

function hostsOverlap(firstHost, secondHost) {
  return hostMatches(firstHost, secondHost) || hostMatches(secondHost, firstHost);
}

function findSiteForUrl(settings, url) {
  if (!isHttpUrl(url)) return null;
  const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  return settings.sites
    .filter((site) => site.enabled !== false && hostMatches(site.host, host))
    .sort((a, b) => b.host.length - a.host.length)[0] ?? null;
}

function makeSiteId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function sanitiseSite(site, fallbackRuleId) {
  return {
    id: String(site.id || makeSiteId()),
    ruleId: safeInteger(site.ruleId, fallbackRuleId, 1, 2_000_000_000),
    host: normaliseHost(site.host),
    enabled: site.enabled !== false,
    exploreMinutes: safeInteger(site.exploreMinutes, DEFAULT_SETTINGS.defaultExploreMinutes),
    cooldownMinutes: safeInteger(site.cooldownMinutes, DEFAULT_SETTINGS.defaultCooldownMinutes)
  };
}

async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const raw = stored[SETTINGS_KEY];
  if (!raw || !Array.isArray(raw.sites)) {
    const defaults = cloneDefaultSettings();
    await chrome.storage.local.set({ [SETTINGS_KEY]: defaults });
    return defaults;
  }

  const settings = {
    defaultExploreMinutes: safeInteger(raw.defaultExploreMinutes, DEFAULT_SETTINGS.defaultExploreMinutes),
    defaultCooldownMinutes: safeInteger(raw.defaultCooldownMinutes, DEFAULT_SETTINGS.defaultCooldownMinutes),
    nextRuleId: safeInteger(raw.nextRuleId, 1, 1, 2_000_000_000),
    sites: []
  };

  const seenIds = new Set();
  const seenRuleIds = new Set();
  for (const rawSite of raw.sites) {
    try {
      const site = sanitiseSite(rawSite, settings.nextRuleId++);
      if (seenIds.has(site.id) || seenRuleIds.has(site.ruleId)) continue;
      seenIds.add(site.id);
      seenRuleIds.add(site.ruleId);
      settings.sites.push(site);
      settings.nextRuleId = Math.max(settings.nextRuleId, site.ruleId + 1);
    } catch (error) {
      console.warn('Ignoring invalid site setting:', error);
    }
  }

  return settings;
}

async function saveSettings(settings) {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

async function getStates() {
  const stored = await chrome.storage.local.get(STATES_KEY);
  return stored[STATES_KEY] && typeof stored[STATES_KEY] === 'object' ? stored[STATES_KEY] : {};
}

async function saveStates(states) {
  await chrome.storage.local.set({ [STATES_KEY]: states });
}

function evaluateState(site, state, now = Date.now()) {
  if (!state) return { phase: 'ready', remainingMs: 0, state: null };

  if (state.phase === 'explore') {
    const exploreUntil = Number(state.exploreUntil) || 0;
    const cooldownUntil = Number(state.cooldownUntil) || (exploreUntil + site.cooldownMinutes * MINUTE_MS);
    if (now < exploreUntil) {
      return {
        phase: 'explore',
        remainingMs: exploreUntil - now,
        state: { ...state, exploreUntil, cooldownUntil }
      };
    }
    if (now < cooldownUntil) {
      return {
        phase: 'cooldown',
        remainingMs: cooldownUntil - now,
        state: { ...state, phase: 'cooldown', exploreUntil, cooldownUntil }
      };
    }
    return { phase: 'ready', remainingMs: 0, state: null };
  }

  if (state.phase === 'cooldown') {
    const cooldownUntil = Number(state.cooldownUntil) || 0;
    if (now < cooldownUntil) {
      return {
        phase: 'cooldown',
        remainingMs: cooldownUntil - now,
        state: { ...state, cooldownUntil }
      };
    }
  }

  return { phase: 'ready', remainingMs: 0, state: null };
}

function publicStatus(site, evaluation) {
  return {
    tracked: true,
    site: { ...site },
    phase: evaluation.phase,
    remainingMs: Math.max(0, evaluation.remainingMs),
    exploreUntil: evaluation.state?.exploreUntil ?? null,
    cooldownUntil: evaluation.state?.cooldownUntil ?? null
  };
}

function exploreAlarmName(siteId) {
  return `${EXPLORE_ALARM_PREFIX}${siteId}`;
}

function cooldownAlarmName(siteId) {
  return `${COOLDOWN_ALARM_PREFIX}${siteId}`;
}

async function clearSiteAlarms(siteId) {
  await Promise.all([
    chrome.alarms.clear(exploreAlarmName(siteId)),
    chrome.alarms.clear(cooldownAlarmName(siteId))
  ]);
}

async function removeBlockingRule(site) {
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [site.ruleId] });
  } catch (error) {
    console.warn(`Could not remove blocking rule for ${site.host}:`, error);
  }
}

async function installBlockingRule(site) {
  const blockUrl = chrome.runtime.getURL(`blocked.html?siteId=${encodeURIComponent(site.id)}`);
  const rule = {
    id: site.ruleId,
    priority: 10,
    action: {
      type: 'redirect',
      redirect: { url: blockUrl }
    },
    condition: {
      requestDomains: [site.host],
      resourceTypes: ['main_frame']
    }
  };

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [site.ruleId],
    addRules: [rule]
  });
}

async function rememberAttempt(tabId, siteId, url) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const stored = await chrome.storage.session.get(ATTEMPTS_KEY);
  const attempts = stored[ATTEMPTS_KEY] && typeof stored[ATTEMPTS_KEY] === 'object'
    ? stored[ATTEMPTS_KEY]
    : {};
  attempts[String(tabId)] = { siteId, url, at: Date.now() };

  const entries = Object.entries(attempts)
    .sort(([, a], [, b]) => (b.at || 0) - (a.at || 0))
    .slice(0, 200);
  await chrome.storage.session.set({ [ATTEMPTS_KEY]: Object.fromEntries(entries) });
}

async function getRememberedAttempt(tabId, siteId) {
  const stored = await chrome.storage.session.get(ATTEMPTS_KEY);
  const attempt = stored[ATTEMPTS_KEY]?.[String(tabId)];
  if (attempt?.siteId === siteId && isHttpUrl(attempt.url)) return attempt.url;
  return null;
}

async function redirectTabToBlock(tabId, site, attemptedUrl) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  await rememberAttempt(tabId, site.id, attemptedUrl);
  const url = chrome.runtime.getURL(`blocked.html?siteId=${encodeURIComponent(site.id)}`);
  try {
    await chrome.tabs.update(tabId, { url });
  } catch (error) {
    console.warn(`Could not redirect tab ${tabId}:`, error);
  }
}

async function getOpenTabsForSite(site) {
  const tabs = await chrome.tabs.query({});
  return tabs.filter((tab) => {
    if (!Number.isInteger(tab.id) || !tab.url || !isHttpUrl(tab.url)) return false;
    const host = new URL(tab.url).hostname.toLowerCase().replace(/\.$/, '');
    return hostMatches(site.host, host);
  });
}

async function blockOpenTabsForSite(site) {
  const tabs = await getOpenTabsForSite(site);
  await Promise.all(tabs.map((tab) => redirectTabToBlock(tab.id, site, tab.url)));
}

async function startExplore(site, states, now = Date.now()) {
  const exploreUntil = now + site.exploreMinutes * MINUTE_MS;
  const cooldownUntil = exploreUntil + site.cooldownMinutes * MINUTE_MS;

  if (site.exploreMinutes <= 0) {
    const state = {
      phase: 'cooldown',
      exploreStartedAt: now,
      exploreUntil: now,
      cooldownUntil
    };
    if (site.cooldownMinutes <= 0) {
      delete states[site.id];
      await removeBlockingRule(site);
      await clearSiteAlarms(site.id);
      return { phase: 'ready', remainingMs: 0, state: null };
    }
    states[site.id] = state;
    await saveStates(states);
    await installBlockingRule(site);
    await chrome.alarms.create(cooldownAlarmName(site.id), { when: cooldownUntil });
    return { phase: 'cooldown', remainingMs: cooldownUntil - now, state };
  }

  const state = {
    phase: 'explore',
    exploreStartedAt: now,
    exploreUntil,
    cooldownUntil
  };
  states[site.id] = state;
  await saveStates(states);
  await removeBlockingRule(site);
  await clearSiteAlarms(site.id);
  await chrome.alarms.create(exploreAlarmName(site.id), { when: exploreUntil });
  return { phase: 'explore', remainingMs: exploreUntil - now, state };
}

async function reconcileSiteState(site, states, { blockTabs = false } = {}) {
  const now = Date.now();
  const evaluation = evaluateState(site, states[site.id], now);

  if (evaluation.phase === 'ready') {
    if (states[site.id]) {
      delete states[site.id];
      await saveStates(states);
    }
    await clearSiteAlarms(site.id);
    await removeBlockingRule(site);
    return evaluation;
  }

  states[site.id] = evaluation.state;
  await saveStates(states);

  if (evaluation.phase === 'explore') {
    await removeBlockingRule(site);
    await chrome.alarms.create(exploreAlarmName(site.id), { when: evaluation.state.exploreUntil });
    await chrome.alarms.clear(cooldownAlarmName(site.id));
  } else {
    await installBlockingRule(site);
    await chrome.alarms.clear(exploreAlarmName(site.id));
    await chrome.alarms.create(cooldownAlarmName(site.id), { when: evaluation.state.cooldownUntil });
    if (blockTabs) await blockOpenTabsForSite(site);
  }

  return evaluation;
}

async function processNavigation(tabId, url) {
  return serialise(async () => {
    const settings = await getSettings();
    const site = findSiteForUrl(settings, url);
    if (!site) return { tracked: false, allowed: true };

    const states = await getStates();
    let evaluation = await reconcileSiteState(site, states);

    if (evaluation.phase === 'ready') {
      evaluation = await startExplore(site, states);
    }

    if (evaluation.phase === 'cooldown') {
      await rememberAttempt(tabId, site.id, url);
      return { ...publicStatus(site, evaluation), allowed: false };
    }

    return { ...publicStatus(site, evaluation), allowed: true };
  });
}

async function ensureTabAllowed(tabId, url) {
  if (!isHttpUrl(url)) return;
  const result = await processNavigation(tabId, url);
  if (result.tracked && !result.allowed) {
    await redirectTabToBlock(tabId, result.site, url);
  }
}

async function getStatusBySiteId(siteId, tabId = null) {
  return serialise(async () => {
    const settings = await getSettings();
    const site = settings.sites.find((item) => item.id === siteId);
    if (!site || site.enabled === false) return { tracked: false };

    const states = await getStates();
    const evaluation = await reconcileSiteState(site, states);
    const attemptedUrl = Number.isInteger(tabId)
      ? await getRememberedAttempt(tabId, site.id)
      : null;

    return {
      ...publicStatus(site, evaluation),
      attemptedUrl: attemptedUrl || `https://${site.host}/`
    };
  });
}

async function getStatusForUrl(url) {
  return serialise(async () => {
    const settings = await getSettings();
    const site = findSiteForUrl(settings, url);
    if (!site) {
      return {
        tracked: false,
        defaults: {
          exploreMinutes: settings.defaultExploreMinutes,
          cooldownMinutes: settings.defaultCooldownMinutes
        }
      };
    }
    const states = await getStates();
    const evaluation = await reconcileSiteState(site, states);
    return publicStatus(site, evaluation);
  });
}

async function getAllData() {
  return serialise(async () => {
    const settings = await getSettings();
    const states = await getStates();
    const statuses = {};

    for (const site of settings.sites) {
      if (site.enabled === false) {
        statuses[site.id] = { tracked: true, site: { ...site }, phase: 'disabled', remainingMs: 0 };
        continue;
      }
      const evaluation = await reconcileSiteState(site, states);
      statuses[site.id] = publicStatus(site, evaluation);
    }

    return { settings, statuses };
  });
}

async function addSite(input, overrides = {}) {
  return serialise(async () => {
    const settings = await getSettings();
    const host = normaliseHost(input);
    const duplicate = settings.sites.find((site) => hostsOverlap(site.host, host));
    if (duplicate) {
      throw new Error(`${host} overlaps the existing rule for ${duplicate.host}. Use one rule for the parent hostname.`);
    }

    const site = {
      id: makeSiteId(),
      ruleId: settings.nextRuleId++,
      host,
      enabled: true,
      exploreMinutes: safeInteger(overrides.exploreMinutes, settings.defaultExploreMinutes),
      cooldownMinutes: safeInteger(overrides.cooldownMinutes, settings.defaultCooldownMinutes)
    };
    settings.sites.push(site);
    await saveSettings(settings);

    const openTabs = await getOpenTabsForSite(site);
    if (openTabs.length > 0) {
      const states = await getStates();
      const evaluation = await startExplore(site, states);
      if (evaluation.phase === 'cooldown') await blockOpenTabsForSite(site);
    }

    return site;
  });
}

async function updateSite(siteId, changes) {
  return serialise(async () => {
    const settings = await getSettings();
    const site = settings.sites.find((item) => item.id === siteId);
    if (!site) throw new Error('Website rule not found.');

    const oldHost = site.host;
    const oldEnabled = site.enabled;
    if (Object.prototype.hasOwnProperty.call(changes, 'host')) {
      const host = normaliseHost(changes.host);
      const duplicate = settings.sites.find((item) => item.id !== siteId && hostsOverlap(item.host, host));
      if (duplicate) {
        throw new Error(`${host} overlaps the existing rule for ${duplicate.host}. Use one rule for the parent hostname.`);
      }
      site.host = host;
    }
    if (Object.prototype.hasOwnProperty.call(changes, 'enabled')) {
      site.enabled = Boolean(changes.enabled);
    }
    if (Object.prototype.hasOwnProperty.call(changes, 'exploreMinutes')) {
      site.exploreMinutes = safeInteger(changes.exploreMinutes, site.exploreMinutes);
    }
    if (Object.prototype.hasOwnProperty.call(changes, 'cooldownMinutes')) {
      site.cooldownMinutes = safeInteger(changes.cooldownMinutes, site.cooldownMinutes);
    }

    await saveSettings(settings);

    if (oldHost !== site.host || oldEnabled !== site.enabled) {
      const states = await getStates();
      delete states[site.id];
      await saveStates(states);
      await clearSiteAlarms(site.id);
      await removeBlockingRule(site);

      if (site.enabled !== false) {
        const openTabs = await getOpenTabsForSite(site);
        if (openTabs.length > 0) {
          const freshStates = await getStates();
          const evaluation = await startExplore(site, freshStates);
          if (evaluation.phase === 'cooldown') await blockOpenTabsForSite(site);
        }
      }
    }

    return site;
  });
}

async function removeSite(siteId) {
  return serialise(async () => {
    const settings = await getSettings();
    const index = settings.sites.findIndex((item) => item.id === siteId);
    if (index < 0) return false;
    const [site] = settings.sites.splice(index, 1);
    await saveSettings(settings);

    const states = await getStates();
    delete states[site.id];
    await saveStates(states);
    await clearSiteAlarms(site.id);
    await removeBlockingRule(site);
    return true;
  });
}

async function resetSite(siteId) {
  return serialise(async () => {
    const settings = await getSettings();
    const site = settings.sites.find((item) => item.id === siteId);
    if (!site) throw new Error('Website rule not found.');

    const states = await getStates();
    delete states[site.id];
    await saveStates(states);
    await clearSiteAlarms(site.id);
    await removeBlockingRule(site);
    return true;
  });
}

async function saveDefaults(defaultExploreMinutes, defaultCooldownMinutes) {
  return serialise(async () => {
    const settings = await getSettings();
    settings.defaultExploreMinutes = safeInteger(defaultExploreMinutes, settings.defaultExploreMinutes);
    settings.defaultCooldownMinutes = safeInteger(defaultCooldownMinutes, settings.defaultCooldownMinutes);
    await saveSettings(settings);
    return settings;
  });
}

async function reconcileEverythingInternal({ blockTabs = true } = {}) {
    const settings = await getSettings();
    const states = await getStates();
    const validSiteIds = new Set(settings.sites.map((site) => site.id));
    let statesChanged = false;

    for (const key of Object.keys(states)) {
      if (!validSiteIds.has(key)) {
        delete states[key];
        statesChanged = true;
      }
    }
    if (statesChanged) await saveStates(states);

    const dynamicRules = await chrome.declarativeNetRequest.getDynamicRules();
    const validRuleIds = new Set(settings.sites.map((site) => site.ruleId));
    const orphanRuleIds = dynamicRules
      .map((rule) => rule.id)
      .filter((ruleId) => !validRuleIds.has(ruleId));
    if (orphanRuleIds.length) {
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: orphanRuleIds });
    }

    for (const site of settings.sites) {
      if (site.enabled === false) {
        if (states[site.id]) {
          delete states[site.id];
          await saveStates(states);
        }
        await clearSiteAlarms(site.id);
        await removeBlockingRule(site);
        continue;
      }
      await reconcileSiteState(site, states, { blockTabs });
    }
}

async function reconcileEverything(options = {}) {
  return serialise(() => reconcileEverythingInternal(options));
}

async function handleAlarm(alarm) {
  await serialise(async () => {
    if (alarm.name === MAINTENANCE_ALARM) {
      await reconcileEverythingInternal({ blockTabs: true });
      return;
    }

    const isExplore = alarm.name.startsWith(EXPLORE_ALARM_PREFIX);
    const isCooldown = alarm.name.startsWith(COOLDOWN_ALARM_PREFIX);
    if (!isExplore && !isCooldown) return;

    const siteId = alarm.name.slice((isExplore ? EXPLORE_ALARM_PREFIX : COOLDOWN_ALARM_PREFIX).length);
    const settings = await getSettings();
    const site = settings.sites.find((item) => item.id === siteId);
    if (!site || site.enabled === false) return;
    const states = await getStates();
    await reconcileSiteState(site, states, { blockTabs: isExplore });
  });
}

chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId !== 0 || details.tabId < 0 || !isHttpUrl(details.url)) return;
  processNavigation(details.tabId, details.url).then((result) => {
    if (result.tracked && !result.allowed) {
      return redirectTabToBlock(details.tabId, result.site, details.url);
    }
    return undefined;
  }).catch(console.error);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url) await ensureTabAllowed(tabId, tab.url);
  } catch (error) {
    console.warn('Could not inspect activated tab:', error);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || (changeInfo.status === 'complete' ? tab.url : null);
  if (!url || !isHttpUrl(url)) return;
  ensureTabAllowed(tabId, url).catch(console.error);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const stored = await chrome.storage.session.get(ATTEMPTS_KEY);
  const attempts = stored[ATTEMPTS_KEY];
  if (!attempts?.[String(tabId)]) return;
  delete attempts[String(tabId)];
  await chrome.storage.session.set({ [ATTEMPTS_KEY]: attempts });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  handleAlarm(alarm).catch(console.error);
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await reconcileEverything({ blockTabs: true });
  await chrome.alarms.create(MAINTENANCE_ALARM, { periodInMinutes: 1 });
  if (reason === 'install') await chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(async () => {
  await reconcileEverything({ blockTabs: true });
  await chrome.alarms.create(MAINTENANCE_ALARM, { periodInMinutes: 1 });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const respond = async () => {
    switch (message?.type) {
      case 'getAllData':
        return getAllData();
      case 'getStatusForUrl':
        return getStatusForUrl(message.url);
      case 'getStatusBySiteId':
        return getStatusBySiteId(message.siteId, sender.tab?.id ?? null);
      case 'addSite':
        return addSite(message.input, message.overrides);
      case 'beginForUrl':
        return processNavigation(sender.tab?.id ?? -1, message.url);
      case 'updateSite':
        return updateSite(message.siteId, message.changes || {});
      case 'removeSite':
        return removeSite(message.siteId);
      case 'resetSite':
        return resetSite(message.siteId);
      case 'saveDefaults':
        return saveDefaults(message.defaultExploreMinutes, message.defaultCooldownMinutes);
      case 'openOptions':
        await chrome.runtime.openOptionsPage();
        return true;
      default:
        throw new Error('Unknown extension message.');
    }
  };

  respond()
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
  return true;
});

// Recreate state-derived alarms/rules whenever the service worker is started.
reconcileEverything({ blockTabs: true })
  .then(() => chrome.alarms.create(MAINTENANCE_ALARM, { periodInMinutes: 1 }))
  .catch(console.error);
