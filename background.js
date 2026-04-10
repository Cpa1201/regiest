// background.js — Service Worker: orchestration, state, tab management, message routing

importScripts('data/names.js');

const LOG_PREFIX = '[SimpleAuthFlow:bg]';
const MAIL_PROVIDER_AUTO = 'auto';
const MAIL_PROVIDER_TEMPMAIL = 'tempmail';
const MAIL_PROVIDER_AWAMAIL = 'awamail';
const DEFAULT_MAIL_PROVIDER = MAIL_PROVIDER_AUTO;
const MAIL_PROVIDER_ORDER = [MAIL_PROVIDER_TEMPMAIL, MAIL_PROVIDER_AWAMAIL];
const TEMP_MAIL_BASE_URL = 'https://temp-mail.app';
const AWA_MAIL_BASE_URL = 'https://awamail.com';
const TEMP_MAIL_LABEL = 'Temp Mail';
const AWA_MAIL_LABEL = 'AwaMail';
const TEMP_MAIL_PART = 'main';
const TEMP_MAIL_EXPIRE_MINUTES = 1440;
const AWA_MAIL_COOKIE_DOMAIN = 'awamail.com';
const STOP_ERROR_MESSAGE = 'Flow stopped by user.';
const HUMAN_STEP_DELAY_MIN = 700;
const HUMAN_STEP_DELAY_MAX = 2200;

initializeSessionStorageAccess();

// ============================================================
// State Management (chrome.storage.session)
// ============================================================

const DEFAULT_STATE = {
  currentStep: 0,
  stepStatuses: {
    1: 'pending', 2: 'pending', 3: 'pending', 4: 'pending', 5: 'pending',
    6: 'pending', 7: 'pending', 8: 'pending', 9: 'pending',
  },
  autoRunning: false,
  autoRunCurrentRun: 0,
  autoRunTotalRuns: 1,
  oauthUrl: null,
  mailProvider: DEFAULT_MAIL_PROVIDER,
  activeMailProvider: null,
  email: null,
  password: null,
  accounts: [], // { email, password, createdAt }
  lastEmailTimestamp: null,
  tempMailVisitorId: null,
  seenTempMailMessageKeys: [],
  seenAwaMailMessageKeys: [],
  localhostUrl: null,
  directAuthSuccess: false,
  flowStartTime: null,
  tabRegistry: {},
  logs: [],
  vpsUrl: '',
  customPassword: '',
};

async function getState() {
  const state = await chrome.storage.session.get(null);
  return { ...DEFAULT_STATE, ...state };
}

async function initializeSessionStorageAccess() {
  try {
    if (chrome.storage?.session?.setAccessLevel) {
      await chrome.storage.session.setAccessLevel({
        accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS',
      });
      console.log(LOG_PREFIX, 'Enabled storage.session for content scripts');
    }
  } catch (err) {
    console.warn(LOG_PREFIX, 'Failed to enable storage.session for content scripts:', err?.message || err);
  }
}

async function setState(updates) {
  console.log(LOG_PREFIX, 'storage.set:', JSON.stringify(updates).slice(0, 200));
  await chrome.storage.session.set(updates);
}

function broadcastDataUpdate(payload) {
  chrome.runtime.sendMessage({
    type: 'DATA_UPDATED',
    payload,
  }).catch(() => {});
}

async function setEmailState(email) {
  await setState({ email });
  broadcastDataUpdate({ email });
}

async function setPasswordState(password) {
  await setState({ password });
  broadcastDataUpdate({ password });
}

function normalizeMailProvider(value, fallback = DEFAULT_MAIL_PROVIDER) {
  const normalized = String(value || '').trim().toLowerCase();
  if ([MAIL_PROVIDER_AUTO, MAIL_PROVIDER_TEMPMAIL, MAIL_PROVIDER_AWAMAIL].includes(normalized)) {
    return normalized;
  }
  return fallback;
}

function getMailProviderLabel(provider) {
  switch (normalizeMailProvider(provider, '')) {
    case MAIL_PROVIDER_TEMPMAIL:
      return TEMP_MAIL_LABEL;
    case MAIL_PROVIDER_AWAMAIL:
      return AWA_MAIL_LABEL;
    case MAIL_PROVIDER_AUTO:
      return 'Auto';
    default:
      return 'Mailbox';
  }
}

function getPreferredMailProviderOrder(provider) {
  const normalized = normalizeMailProvider(provider);
  if (normalized === MAIL_PROVIDER_AUTO) {
    return [...MAIL_PROVIDER_ORDER];
  }
  return [normalized];
}

function inferMailProviderFromEmail(email) {
  const domain = String(email || '').trim().toLowerCase().split('@')[1] || '';
  if (domain === 'getmail.pics') {
    return MAIL_PROVIDER_AWAMAIL;
  }
  return null;
}

function getEffectiveMailProvider(state) {
  const activeProvider = normalizeMailProvider(state?.activeMailProvider, '');
  if (activeProvider) {
    return activeProvider;
  }

  const selectedProvider = normalizeMailProvider(state?.mailProvider);
  if (selectedProvider !== MAIL_PROVIDER_AUTO) {
    return selectedProvider;
  }

  return inferMailProviderFromEmail(state?.email) || MAIL_PROVIDER_ORDER[0];
}

async function resetState() {
  console.log(LOG_PREFIX, 'Resetting all state');
  // Preserve settings and persistent data across resets
  const prev = await chrome.storage.session.get([
    'seenCodes',
    'seenInbucketMailIds',
    'seenBurnerMailIds',
    'accounts',
    'tabRegistry',
    'vpsUrl',
    'customPassword',
    'mailProvider',
  ]);
  await chrome.storage.session.clear();
  await chrome.storage.session.set({
    ...DEFAULT_STATE,
    seenCodes: prev.seenCodes || [],
    seenInbucketMailIds: prev.seenInbucketMailIds || [],
    seenBurnerMailIds: prev.seenBurnerMailIds || [],
    accounts: prev.accounts || [],
    tabRegistry: prev.tabRegistry || {},
    vpsUrl: prev.vpsUrl || '',
    customPassword: prev.customPassword || '',
    mailProvider: normalizeMailProvider(prev.mailProvider),
  });
}

/**
 * Generate a random password: 14 chars, mix of uppercase, lowercase, digits, symbols.
 */
function generatePassword() {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%&*?';
  const all = upper + lower + digits + symbols;

  // Ensure at least one of each type
  let pw = '';
  pw += upper[Math.floor(Math.random() * upper.length)];
  pw += lower[Math.floor(Math.random() * lower.length)];
  pw += digits[Math.floor(Math.random() * digits.length)];
  pw += symbols[Math.floor(Math.random() * symbols.length)];

  // Fill remaining 10 chars
  for (let i = 0; i < 10; i++) {
    pw += all[Math.floor(Math.random() * all.length)];
  }

  // Shuffle
  return pw.split('').sort(() => Math.random() - 0.5).join('');
}

// ============================================================
// Tab Registry
// ============================================================

async function getTabRegistry() {
  const state = await getState();
  return state.tabRegistry || {};
}

async function registerTab(source, tabId) {
  const registry = await getTabRegistry();
  registry[source] = { tabId, ready: true };
  await setState({ tabRegistry: registry });
  console.log(LOG_PREFIX, `Tab registered: ${source} -> ${tabId}`);
}

async function clearTabRegistration(source) {
  const registry = await getTabRegistry();
  if (registry[source]) {
    delete registry[source];
    await setState({ tabRegistry: registry });
    console.log(LOG_PREFIX, `Tab registration cleared: ${source}`);
  }
}

async function isTabAlive(source) {
  const registry = await getTabRegistry();
  const entry = registry[source];
  if (!entry) return false;
  try {
    await chrome.tabs.get(entry.tabId);
    return true;
  } catch {
    // Tab no longer exists — clean up registry
    registry[source] = null;
    await setState({ tabRegistry: registry });
    return false;
  }
}

async function getTabId(source) {
  const registry = await getTabRegistry();
  return registry[source]?.tabId || null;
}

// ============================================================
// Command Queue (for content scripts not yet ready)
// ============================================================

const pendingCommands = new Map(); // source -> { message, resolve, reject, timer }

function queueCommand(source, message, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommands.delete(source);
      const err = `Content script on ${source} did not respond in ${timeout / 1000}s. Try refreshing the tab and retry.`;
      console.error(LOG_PREFIX, err);
      reject(new Error(err));
    }, timeout);
    pendingCommands.set(source, { message, resolve, reject, timer });
    console.log(LOG_PREFIX, `Command queued for ${source} (waiting for ready)`);
  });
}

function flushCommand(source, tabId) {
  const pending = pendingCommands.get(source);
  if (pending) {
    clearTimeout(pending.timer);
    pendingCommands.delete(source);
    chrome.tabs.sendMessage(tabId, pending.message).then(pending.resolve).catch(pending.reject);
    console.log(LOG_PREFIX, `Flushed queued command to ${source} (tab ${tabId})`);
  }
}

function cancelPendingCommands(reason = STOP_ERROR_MESSAGE) {
  for (const [source, pending] of pendingCommands.entries()) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
    pendingCommands.delete(source);
    console.log(LOG_PREFIX, `Cancelled queued command for ${source}`);
  }
}

// ============================================================
// Reuse or create tab
// ============================================================

async function reuseOrCreateTab(source, url, options = {}) {
  const alive = await isTabAlive(source);
  if (alive) {
    try {
      const tabId = await getTabId(source);
      const currentTab = await chrome.tabs.get(tabId);
      const sameUrl = currentTab.url === url;
      const shouldReloadOnReuse = sameUrl && options.reloadIfSameUrl;

      const registry = await getTabRegistry();
      if (sameUrl) {
        await chrome.tabs.update(tabId, { active: true });
        console.log(LOG_PREFIX, `Reused tab ${source} (${tabId}) on same URL`);

        if (shouldReloadOnReuse) {
          if (registry[source]) registry[source].ready = false;
          await setState({ tabRegistry: registry });
          await chrome.tabs.reload(tabId);

          await new Promise((resolve) => {
            const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(); }, 30000);
            const listener = (tid, info) => {
              if (tid === tabId && info.status === 'complete') {
                chrome.tabs.onUpdated.removeListener(listener);
                clearTimeout(timer);
                resolve();
              }
            };
            chrome.tabs.onUpdated.addListener(listener);
          });
        }

        if (options.inject) {
          if (registry[source]) registry[source].ready = false;
          await setState({ tabRegistry: registry });
          if (options.injectSource) {
            await chrome.scripting.executeScript({
              target: { tabId },
              func: (injectedSource) => {
                window.__MULTIPAGE_SOURCE = injectedSource;
              },
              args: [options.injectSource],
            });
          }
          await chrome.scripting.executeScript({
            target: { tabId },
            files: options.inject,
          });
          await new Promise(r => setTimeout(r, 500));
        }

        return tabId;
      }

      if (registry[source]) registry[source].ready = false;
      await setState({ tabRegistry: registry });

      await chrome.tabs.update(tabId, { url, active: true });
      console.log(LOG_PREFIX, `Reused tab ${source} (${tabId}), navigated to ${url.slice(0, 60)}`);

      await new Promise((resolve) => {
        const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(); }, 30000);
        const listener = (tid, info) => {
          if (tid === tabId && info.status === 'complete') {
            chrome.tabs.onUpdated.removeListener(listener);
            clearTimeout(timer);
            resolve();
          }
        };
        chrome.tabs.onUpdated.addListener(listener);
      });

      if (options.inject) {
        if (options.injectSource) {
          await chrome.scripting.executeScript({
            target: { tabId },
            func: (injectedSource) => {
              window.__MULTIPAGE_SOURCE = injectedSource;
            },
            args: [options.injectSource],
          });
        }
        await chrome.scripting.executeScript({
          target: { tabId },
          files: options.inject,
        });
      }

      await new Promise(r => setTimeout(r, 500));
      return tabId;
    } catch (err) {
      const message = err?.message || String(err);
      if (!options._didRetry && /No tab with id|tab was closed|cannot be edited right now/i.test(message)) {
        console.warn(LOG_PREFIX, `Tab reuse failed for ${source}, clearing stale registration and retrying: ${message}`);
        await clearTabRegistration(source);
        return reuseOrCreateTab(source, url, { ...options, _didRetry: true });
      }
      throw err;
    }
  }

  // Create new tab
  const tab = await chrome.tabs.create({ url, active: true });
  console.log(LOG_PREFIX, `Created new tab ${source} (${tab.id})`);

  // If dynamic injection needed (VPS panel), inject scripts after load
  if (options.inject) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(); }, 30000);
      const listener = (tabId, info) => {
        if (tabId === tab.id && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          clearTimeout(timer);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
    });
    if (options.injectSource) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (injectedSource) => {
          window.__MULTIPAGE_SOURCE = injectedSource;
        },
        args: [options.injectSource],
      });
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: options.inject,
    });
  }

  return tab.id;
}

// ============================================================
// Send command to content script (with readiness check)
// ============================================================

async function sendToContentScript(source, message) {
  const registry = await getTabRegistry();
  const entry = registry[source];

  if (!entry || !entry.ready) {
    console.log(LOG_PREFIX, `${source} not ready, queuing command`);
    return queueCommand(source, message);
  }

  // Verify tab is still alive
  const alive = await isTabAlive(source);
  if (!alive) {
    // Tab was closed — queue the command, it will be sent when tab is reopened
    console.log(LOG_PREFIX, `${source} tab was closed, queuing command`);
    return queueCommand(source, message);
  }

  console.log(LOG_PREFIX, `Sending to ${source} (tab ${entry.tabId}):`, message.type);
  return chrome.tabs.sendMessage(entry.tabId, message);
}

// ============================================================
// Logging
// ============================================================

async function addLog(message, level = 'info') {
  const state = await getState();
  const logs = state.logs || [];
  const entry = { message, level, timestamp: Date.now() };
  logs.push(entry);
  // Keep last 500 logs
  if (logs.length > 500) logs.splice(0, logs.length - 500);
  await setState({ logs });
  // Broadcast to side panel
  chrome.runtime.sendMessage({ type: 'LOG_ENTRY', payload: entry }).catch(() => {});
}

// ============================================================
// Step Status Management
// ============================================================

async function setStepStatus(step, status) {
  const state = await getState();
  const statuses = { ...state.stepStatuses };
  statuses[step] = status;
  await setState({ stepStatuses: statuses, currentStep: step });
  // Broadcast to side panel
  chrome.runtime.sendMessage({
    type: 'STEP_STATUS_CHANGED',
    payload: { step, status },
  }).catch(() => {});
}

function isStopError(error) {
  const message = typeof error === 'string' ? error : error?.message;
  return message === STOP_ERROR_MESSAGE;
}

function clearStopRequest() {
  stopRequested = false;
}

function throwIfStopped() {
  if (stopRequested) {
    throw new Error(STOP_ERROR_MESSAGE);
  }
}

async function sleepWithStop(ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    throwIfStopped();
    await new Promise(r => setTimeout(r, Math.min(100, ms - (Date.now() - start))));
  }
}

async function humanStepDelay(min = HUMAN_STEP_DELAY_MIN, max = HUMAN_STEP_DELAY_MAX) {
  const duration = Math.floor(Math.random() * (max - min + 1)) + min;
  await sleepWithStop(duration);
}

async function clickWithDebugger(tabId, rect) {
  if (!tabId) {
    throw new Error('No auth tab found for debugger click.');
  }
  if (!rect || !Number.isFinite(rect.centerX) || !Number.isFinite(rect.centerY)) {
    throw new Error('Step 8 debugger fallback needs a valid button position.');
  }

  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (err) {
    throw new Error(
      `Debugger attach failed during step 8 fallback: ${err.message}. ` +
      'If DevTools is open on the auth tab, close it and retry.'
    );
  }

  try {
    const x = Math.round(rect.centerX);
    const y = Math.round(rect.centerY);

    await chrome.debugger.sendCommand(target, 'Page.bringToFront');
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      buttons: 0,
      clickCount: 0,
    });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

async function broadcastStopToContentScripts() {
  const registry = await getTabRegistry();
  for (const entry of Object.values(registry)) {
    if (!entry?.tabId) continue;
    try {
      await chrome.tabs.sendMessage(entry.tabId, {
        type: 'STOP_FLOW',
        source: 'background',
        payload: {},
      });
    } catch {}
  }
}

let stopRequested = false;
let autoRunResumeMode = null;

// ============================================================
// Message Handler (central router)
// ============================================================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log(LOG_PREFIX, `Received: ${message.type} from ${message.source || 'sidepanel'}`, message);

  handleMessage(message, sender).then(response => {
    sendResponse(response);
  }).catch(err => {
    console.error(LOG_PREFIX, 'Handler error:', err);
    sendResponse({ error: err.message });
  });

  return true; // async response
});

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'CONTENT_SCRIPT_READY': {
      const tabId = sender.tab?.id;
      if (tabId && message.source) {
        await registerTab(message.source, tabId);
        flushCommand(message.source, tabId);
        await addLog(`Content script ready: ${message.source} (tab ${tabId})`);
      }
      return { ok: true };
    }

    case 'LOG': {
      const { message: msg, level } = message.payload;
      await addLog(`[${message.source}] ${msg}`, level);
      return { ok: true };
    }

    case 'STEP_COMPLETE': {
      if (stopRequested) {
        await setStepStatus(message.step, 'stopped');
        notifyStepError(message.step, STOP_ERROR_MESSAGE);
        return { ok: true };
      }
      await setStepStatus(message.step, 'completed');
      await addLog(`Step ${message.step} completed`, 'ok');
      await handleStepData(message.step, message.payload);
      notifyStepComplete(message.step, message.payload);
      return { ok: true };
    }

    case 'STEP_ERROR': {
      if (isStopError(message.error)) {
        await setStepStatus(message.step, 'stopped');
        await addLog(`Step ${message.step} stopped by user`, 'warn');
        notifyStepError(message.step, message.error);
      } else {
        await setStepStatus(message.step, 'failed');
        await addLog(`Step ${message.step} failed: ${message.error}`, 'error');
        notifyStepError(message.step, message.error);
      }
      return { ok: true };
    }

    case 'GET_STATE': {
      return await getState();
    }

    case 'RESET': {
      clearStopRequest();
      await resetState();
      await addLog('Flow reset', 'info');
      return { ok: true };
    }

    case 'EXECUTE_STEP': {
      clearStopRequest();
      const step = message.payload.step;
      // Save email if provided (from side panel step 3)
      if (message.payload.email) {
        await setEmailState(message.payload.email);
      }
      await executeStep(step);
      return { ok: true };
    }

    case 'AUTO_RUN': {
      clearStopRequest();
      const totalRuns = Number(message.payload?.totalRuns) || 1;
      autoRunLoop(totalRuns, { resumeExisting: false, startStep: 1 });  // fire-and-forget
      return { ok: true };
    }

    case 'CONTINUE_AUTO_RUN': {
      clearStopRequest();
      const state = await getState();
      const resumeStep = getAutoResumeStep(state);
      if (resumeStep === null) {
        return { error: 'No interrupted workflow to continue.' };
      }
      const totalRuns = Math.max(1, Number(state.autoRunTotalRuns) || 1);
      autoRunLoop(totalRuns, { resumeExisting: true, startStep: resumeStep });  // fire-and-forget
      return { ok: true };
    }

    case 'RESUME_AUTO_RUN': {
      clearStopRequest();
      if (message.payload.email) {
        await setEmailState(message.payload.email);
      }
      resumeAutoRun();  // fire-and-forget
      return { ok: true };
    }

    case 'SAVE_SETTING': {
      const updates = {};
      if (message.payload.vpsUrl !== undefined) updates.vpsUrl = message.payload.vpsUrl;
      if (message.payload.customPassword !== undefined) updates.customPassword = message.payload.customPassword;
      if (message.payload.mailProvider !== undefined) {
        updates.mailProvider = normalizeMailProvider(message.payload.mailProvider);
      }
      await setState(updates);
      if (updates.mailProvider) {
        broadcastDataUpdate({ mailProvider: updates.mailProvider });
      }
      return { ok: true };
    }

    // Side panel data updates
    case 'SAVE_EMAIL': {
      await setEmailState(message.payload.email);
      return { ok: true, email: message.payload.email };
    }

    case 'FETCH_MAILBOX_EMAIL':
    case 'FETCH_TEMP_MAIL_EMAIL': {
      clearStopRequest();
      const result = await fetchConfiguredMailboxEmail({
        ...(message.payload || {}),
        ...(message.type === 'FETCH_TEMP_MAIL_EMAIL' ? { provider: MAIL_PROVIDER_TEMPMAIL } : {}),
      });
      return { ok: true, ...result };
    }

    case 'STOP_FLOW': {
      await requestStop();
      return { ok: true };
    }

    default:
      console.warn(LOG_PREFIX, `Unknown message type: ${message.type}`);
      return { error: `Unknown message type: ${message.type}` };
  }
}

// ============================================================
// Step Data Handlers
// ============================================================

async function handleStepData(step, payload) {
  switch (step) {
    case 1:
      if (payload.oauthUrl) {
        await setState({ oauthUrl: payload.oauthUrl });
        broadcastDataUpdate({ oauthUrl: payload.oauthUrl });
      }
      break;
    case 3:
      if (payload.email) await setEmailState(payload.email);
      break;
    case 4:
      if (payload.emailTimestamp) await setState({ lastEmailTimestamp: payload.emailTimestamp });
      break;
    case 8:
      if (payload.localhostUrl) {
        await setState({ localhostUrl: payload.localhostUrl, directAuthSuccess: false });
        broadcastDataUpdate({ localhostUrl: payload.localhostUrl });
      } else if (payload.directAuthSuccess) {
        await setState({ directAuthSuccess: true });
      }
      break;
  }
}

// ============================================================
// Step Completion Waiting
// ============================================================

// Map of step -> { resolve, reject } for waiting on step completion
const stepWaiters = new Map();
let resumeWaiter = null;

function waitForStepComplete(step, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    throwIfStopped();
    const timer = setTimeout(() => {
      stepWaiters.delete(step);
      reject(new Error(`Step ${step} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);

    stepWaiters.set(step, {
      resolve: (data) => { clearTimeout(timer); stepWaiters.delete(step); resolve(data); },
      reject: (err) => { clearTimeout(timer); stepWaiters.delete(step); reject(err); },
    });
  });
}

function notifyStepComplete(step, payload) {
  const waiter = stepWaiters.get(step);
  if (waiter) waiter.resolve(payload);
}

function notifyStepError(step, error) {
  const waiter = stepWaiters.get(step);
  if (waiter) waiter.reject(new Error(error));
}

async function markRunningStepsStopped() {
  const state = await getState();
  const runningSteps = Object.entries(state.stepStatuses || {})
    .filter(([, status]) => status === 'running')
    .map(([step]) => Number(step));

  for (const step of runningSteps) {
    await setStepStatus(step, 'stopped');
  }
}

async function requestStop() {
  if (stopRequested) return;

  stopRequested = true;
  cancelPendingCommands();
  if (webNavListener) {
    chrome.webNavigation.onBeforeNavigate.removeListener(webNavListener);
    webNavListener = null;
  }

  await addLog('Stop requested. Cancelling current operations...', 'warn');
  await broadcastStopToContentScripts();

  for (const waiter of stepWaiters.values()) {
    waiter.reject(new Error(STOP_ERROR_MESSAGE));
  }
  stepWaiters.clear();

  if (resumeWaiter) {
    resumeWaiter.reject(new Error(STOP_ERROR_MESSAGE));
    resumeWaiter = null;
  }
  autoRunResumeMode = null;

  await markRunningStepsStopped();
  autoRunActive = false;
  await setState({ autoRunning: false });
  chrome.runtime.sendMessage({
    type: 'AUTO_RUN_STATUS',
    payload: { phase: 'stopped', currentRun: autoRunCurrentRun, totalRuns: autoRunTotalRuns },
  }).catch(() => {});
}

// ============================================================
// Step Execution
// ============================================================

async function executeStep(step) {
  console.log(LOG_PREFIX, `Executing step ${step}`);
  throwIfStopped();
  await setStepStatus(step, 'running');
  await addLog(`Step ${step} started`);
  await humanStepDelay();

  const state = await getState();

  // Set flow start time on first step
  if (step === 1 && !state.flowStartTime) {
    await setState({ flowStartTime: Date.now() });
  }

  try {
    switch (step) {
      case 1: await executeStep1(state); break;
      case 2: await executeStep2(state); break;
      case 3: await executeStep3(state); break;
      case 4: await executeStep4(state); break;
      case 5: await executeStep5(state); break;
      case 6: await executeStep6(state); break;
      case 7: await executeStep7(state); break;
      case 8: await executeStep8(state); break;
      case 9: await executeStep9(state); break;
      default:
        throw new Error(`Unknown step: ${step}`);
    }
  } catch (err) {
    if (isStopError(err)) {
      await setStepStatus(step, 'stopped');
      await addLog(`Step ${step} stopped by user`, 'warn');
      throw err;
    }
    await setStepStatus(step, 'failed');
    await addLog(`Step ${step} failed: ${err.message}`, 'error');
    throw err;
  }
}

/**
 * Execute a step and wait for it to complete before returning.
 * @param {number} step
 * @param {number} delayAfter - ms to wait after completion (for page transitions)
 */
async function executeStepAndWait(step, delayAfter = 2000) {
  throwIfStopped();
  const promise = waitForStepComplete(step, 120000);
  await executeStep(step);
  await promise;
  // Extra delay for page transitions / DOM updates
  if (delayAfter > 0) {
    await sleepWithStop(delayAfter + Math.floor(Math.random() * 1200));
  }
}

function normalizeMailText(value) {
  return (value || '').replace(/\s+/g, ' ').trim();
}

function extractVerificationCode(text) {
  const source = text || '';

  const matchCn = source.match(/(?:代码为|验证码[^0-9]*?)[\s：:]*(\d{6})/);
  if (matchCn) return matchCn[1];

  const matchEn = source.match(/code[:\s]+is[:\s]+(\d{6})|code[:\s]+(\d{6})/i);
  if (matchEn) return matchEn[1] || matchEn[2];

  const match6 = source.match(/\b(\d{6})\b/);
  if (match6) return match6[1];

  return null;
}

function createTempMailVisitorId() {
  if (globalThis.crypto?.randomUUID) {
    return `ext-${globalThis.crypto.randomUUID()}`;
  }
  return `ext-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function buildTempMailUrl(path, params = {}) {
  const url = new URL(path, TEMP_MAIL_BASE_URL);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

async function tempMailFetchJson(path, options = {}) {
  const { visitorId, params = {} } = options;
  const response = await fetch(buildTempMailUrl(path, params), {
    method: 'GET',
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
      ...(visitorId ? { 'visitor-id': visitorId } : {}),
    },
  });

  const rawText = await response.text();
  let payload = null;
  try {
    payload = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new Error(`${TEMP_MAIL_LABEL} API returned invalid JSON: ${rawText.slice(0, 200)}`);
  }

  if (!response.ok) {
    const message = payload?.message || payload?.error || rawText.slice(0, 200) || 'Request failed.';
    throw new Error(`${TEMP_MAIL_LABEL} API ${response.status}: ${message}`);
  }

  return payload;
}

async function ensureTempMailVisitorId(forceNew = false) {
  const state = await getState();
  let visitorId = forceNew ? '' : state.tempMailVisitorId;
  if (!visitorId) {
    visitorId = createTempMailVisitorId();
    await setState({ tempMailVisitorId: visitorId });
  }
  return visitorId;
}

function normalizeTempMailMessages(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.message)) return payload.message;
  if (Array.isArray(payload?.messages)) return payload.messages;
  return [];
}

function collectMailStrings(value, output = [], seen = new WeakSet()) {
  if (value === null || value === undefined) {
    return output;
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    output.push(String(value));
    return output;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectMailStrings(item, output, seen);
    }
    return output;
  }

  if (typeof value === 'object') {
    if (seen.has(value)) {
      return output;
    }
    seen.add(value);
    for (const item of Object.values(value)) {
      collectMailStrings(item, output, seen);
    }
  }

  return output;
}

function getTempMailMessageKey(mail) {
  const explicitKey = mail?.id || mail?.mailId || mail?.messageId || mail?._id || mail?.uid;
  if (explicitKey) return String(explicitKey);

  const fallbackKey = [
    mail?.from,
    mail?.from_address,
    mail?.subject,
    mail?.date,
    mail?.createdAt,
    mail?.receivedAt,
    mail?.content,
    mail?.text_content,
    mail?.html_content,
  ].filter(Boolean).join('|');

  return fallbackKey || JSON.stringify(mail);
}

function getTempMailMessageTimestamp(mail) {
  const candidates = [
    mail?.timestamp,
    mail?.date,
    mail?.createdAt,
    mail?.receivedAt,
    mail?.updatedAt,
    mail?.sentAt,
    mail?.created_at,
    mail?.received_at,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate > 1e12 ? candidate : candidate * 1000;
    }

    if (typeof candidate === 'string') {
      const asNumber = Number(candidate);
      if (Number.isFinite(asNumber) && candidate.trim() !== '') {
        return asNumber > 1e12 ? asNumber : asNumber * 1000;
      }

      const parsed = Date.parse(candidate);
      if (!Number.isNaN(parsed)) {
        return parsed;
      }
    }
  }

  return 0;
}

function includesAnyText(haystack, filters = []) {
  const normalized = normalizeMailText(haystack).toLowerCase();
  return filters.some(filter => filter && normalized.includes(String(filter).toLowerCase()));
}

function selectTempMailVerificationMessage(messages, options = {}) {
  const {
    seenKeys = new Set(),
    senderFilters = [],
    subjectFilters = [],
    filterAfterTimestamp = 0,
  } = options;

  const candidates = messages.map((mail) => {
    const from = normalizeMailText([
      mail?.from,
      mail?.sender,
      mail?.fromName,
      mail?.from_address,
      mail?.from_email,
      mail?.mailFrom,
    ].filter(Boolean).join(' '));

    const subject = normalizeMailText([
      mail?.subject,
      mail?.title,
      mail?.mailSubject,
      mail?.mail_title,
    ].filter(Boolean).join(' '));

    const allText = normalizeMailText(collectMailStrings(mail).join(' '));
    const key = getTempMailMessageKey(mail);
    const timestamp = getTempMailMessageTimestamp(mail);
    const code = extractVerificationCode(allText);

    return {
      mail,
      key,
      timestamp,
      from,
      subject,
      allText,
      code,
    };
  }).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

  const strictMatch = candidates.find((item) => {
    if (!item.code) return false;
    if (seenKeys.has(item.key)) return false;
    if (filterAfterTimestamp && item.timestamp && item.timestamp < filterAfterTimestamp) return false;

    const senderMatch = includesAnyText(item.from || item.allText, senderFilters);
    const subjectMatch = includesAnyText(item.subject || item.allText, subjectFilters);
    const keywordMatch = /openai|chatgpt|verify|verification|confirm|login|验证码|代码|code/i.test(item.allText);

    return senderMatch || subjectMatch || keywordMatch;
  });

  if (strictMatch) {
    return strictMatch;
  }

  return candidates.find((item) => {
    if (!item.code) return false;
    if (seenKeys.has(item.key)) return false;
    if (filterAfterTimestamp && item.timestamp && item.timestamp < filterAfterTimestamp) return false;
    return true;
  }) || null;
}

async function fetchTempMailEmail(options = {}) {
  throwIfStopped();
  const { generateNew = true } = options;
  const state = await getState();

  let visitorId = await ensureTempMailVisitorId(false);
  let refresh = Boolean(generateNew && state.tempMailVisitorId);

  await addLog(`Temp Mail: ${generateNew ? 'requesting new mailbox' : 'loading current mailbox'}...`);

  let result = await tempMailFetchJson('/api/mail/address', {
    visitorId,
    params: {
      refresh,
      expire: TEMP_MAIL_EXPIRE_MINUTES,
      part: TEMP_MAIL_PART,
    },
  });

  let email = normalizeMailText(result?.address || '');

  if (generateNew && state.email && email && email === state.email) {
    visitorId = await ensureTempMailVisitorId(true);
    result = await tempMailFetchJson('/api/mail/address', {
      visitorId,
      params: {
        refresh: false,
        expire: TEMP_MAIL_EXPIRE_MINUTES,
        part: TEMP_MAIL_PART,
      },
    });
    email = normalizeMailText(result?.address || '');
    refresh = false;
  }

  if (!email) {
    throw new Error('Temp Mail address not returned.');
  }

  await setState({
    activeMailProvider: MAIL_PROVIDER_TEMPMAIL,
    tempMailVisitorId: visitorId,
    seenTempMailMessageKeys: generateNew ? [] : (state.seenTempMailMessageKeys || []),
    lastEmailTimestamp: generateNew ? null : state.lastEmailTimestamp,
  });
  await setEmailState(email);
  await addLog(`Temp Mail: ${refresh ? 'refreshed' : 'loaded'} ${email}`, 'ok');
  return email;
}

async function pollTempMailInbox(step, payload = {}) {
  const {
    senderFilters = [],
    subjectFilters = [],
    maxAttempts = 20,
    intervalMs = 3000,
    filterAfterTimestamp = 0,
  } = payload;

  const state = await getState();
  if (!state.tempMailVisitorId) {
    throw new Error('No Temp Mail session. Please use Auto to fetch the mailbox first.');
  }

  const seenKeys = new Set(Array.isArray(state.seenTempMailMessageKeys) ? state.seenTempMailMessageKeys : []);
  await addLog(`Step ${step}: Starting ${TEMP_MAIL_LABEL} inbox poll (max ${maxAttempts} attempts)`);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfStopped();
    await addLog(`Polling ${TEMP_MAIL_LABEL} inbox... attempt ${attempt}/${maxAttempts}`);

    const inbox = await tempMailFetchJson('/api/mail/list', {
      visitorId: state.tempMailVisitorId,
      params: { part: TEMP_MAIL_PART },
    });

    const messages = normalizeTempMailMessages(inbox);
    const matched = selectTempMailVerificationMessage(messages, {
      seenKeys,
      senderFilters,
      subjectFilters,
      filterAfterTimestamp,
    });

    if (matched) {
      seenKeys.add(matched.key);
      const emailTimestamp = matched.timestamp || Date.now();
      await setState({
        seenTempMailMessageKeys: [...seenKeys].slice(-200),
        lastEmailTimestamp: emailTimestamp,
      });

      await addLog(`Step ${step}: Code found: ${matched.code} (${matched.key.slice(0, 80)})`, 'ok');
      return {
        ok: true,
        code: matched.code,
        emailTimestamp,
        mailId: matched.key,
      };
    }

    if (attempt < maxAttempts) {
      await sleepWithStop(intervalMs);
    }
  }

  throw new Error(`No matching verification email found in ${TEMP_MAIL_LABEL} after ${(maxAttempts * intervalMs / 1000).toFixed(0)}s.`);
}

function buildAwaMailUrl(path = '/', params = {}) {
  const url = new URL(path, AWA_MAIL_BASE_URL);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

async function removeAwaMailSessionCookie() {
  if (!chrome.cookies?.getAll) {
    return;
  }

  const cookies = await chrome.cookies.getAll({ domain: AWA_MAIL_COOKIE_DOMAIN });
  const sessionCookies = cookies.filter((cookie) => cookie.name === 'awamail_session');

  for (const cookie of sessionCookies) {
    const domain = String(cookie.domain || AWA_MAIL_COOKIE_DOMAIN).replace(/^\./, '');
    const protocol = cookie.secure ? 'https' : 'http';
    const url = `${protocol}://${domain}${cookie.path || '/'}`;
    try {
      await chrome.cookies.remove({
        url,
        name: cookie.name,
        storeId: cookie.storeId,
      });
    } catch (error) {
      console.warn(LOG_PREFIX, 'Failed to remove AwaMail session cookie:', error?.message || error);
    }
  }
}

function extractAwaMailEmailFromHtml(html) {
  const source = String(html || '');
  const match = source.match(/id=["']email-input["'][^>]*value=["']([^"']+)["']/i);
  return normalizeMailText(match?.[1] || '');
}

async function bootstrapAwaMailSession(forceNew = false) {
  if (forceNew) {
    await removeAwaMailSessionCookie();
  }

  const response = await fetch(buildAwaMailUrl('/'), {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(`${AWA_MAIL_LABEL} bootstrap ${response.status}: ${rawText.slice(0, 200) || 'Request failed.'}`);
  }

  return rawText;
}

async function awaMailFetchJson(path, options = {}) {
  const {
    method = 'GET',
    params = {},
    headers = {},
    body,
  } = options;

  const response = await fetch(buildAwaMailUrl(path, params), {
    method,
    cache: 'no-store',
    credentials: 'include',
    headers: {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      Referer: `${AWA_MAIL_BASE_URL}/`,
      'X-Requested-With': 'XMLHttpRequest',
      ...headers,
    },
    ...(body !== undefined ? { body } : {}),
  });

  const rawText = await response.text();
  let payload = null;
  try {
    payload = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new Error(`${AWA_MAIL_LABEL} API returned invalid JSON: ${rawText.slice(0, 200)}`);
  }

  if (!response.ok) {
    const message = payload?.error || payload?.message || rawText.slice(0, 200) || 'Request failed.';
    throw new Error(`${AWA_MAIL_LABEL} API ${response.status}: ${message}`);
  }

  return payload;
}

function normalizeAwaMailMessages(payload) {
  if (Array.isArray(payload?.data?.emails)) return payload.data.emails;
  if (Array.isArray(payload?.emails)) return payload.emails;
  return [];
}

async function fetchAwaMailEmail(options = {}) {
  throwIfStopped();
  const { generateNew = true } = options;
  const state = await getState();

  await addLog(`${AWA_MAIL_LABEL}: ${generateNew ? 'requesting new mailbox' : 'loading current mailbox'}...`);

  let email = '';

  if (!generateNew) {
    const html = await bootstrapAwaMailSession(false);
    email = extractAwaMailEmailFromHtml(html);
  }

  if (!email) {
    await bootstrapAwaMailSession(generateNew);
    let result = await awaMailFetchJson('/welcome/change_mailbox', { method: 'POST' });
    email = normalizeMailText(result?.data?.email_address || result?.data?.address || '');

    if (generateNew && state.email && email && email === state.email) {
      await bootstrapAwaMailSession(true);
      result = await awaMailFetchJson('/welcome/change_mailbox', { method: 'POST' });
      email = normalizeMailText(result?.data?.email_address || result?.data?.address || '');
    }
  }

  if (!email) {
    throw new Error(`${AWA_MAIL_LABEL} address not returned.`);
  }

  await setState({
    activeMailProvider: MAIL_PROVIDER_AWAMAIL,
    seenAwaMailMessageKeys: generateNew ? [] : (state.seenAwaMailMessageKeys || []),
    lastEmailTimestamp: generateNew ? null : state.lastEmailTimestamp,
  });
  await setEmailState(email);
  await addLog(`${AWA_MAIL_LABEL}: loaded ${email}`, 'ok');
  return email;
}

async function pollAwaMailInbox(step, payload = {}) {
  const {
    senderFilters = [],
    subjectFilters = [],
    maxAttempts = 20,
    intervalMs = 3000,
    filterAfterTimestamp = 0,
  } = payload;

  const state = await getState();
  const seenKeys = new Set(Array.isArray(state.seenAwaMailMessageKeys) ? state.seenAwaMailMessageKeys : []);
  await addLog(`Step ${step}: Starting ${AWA_MAIL_LABEL} inbox poll (max ${maxAttempts} attempts)`);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfStopped();
    await addLog(`Polling ${AWA_MAIL_LABEL} inbox... attempt ${attempt}/${maxAttempts}`);

    const inbox = await awaMailFetchJson('/welcome/get_emails');
    const messages = normalizeAwaMailMessages(inbox);
    const matched = selectTempMailVerificationMessage(messages, {
      seenKeys,
      senderFilters,
      subjectFilters,
      filterAfterTimestamp,
    });

    if (matched) {
      seenKeys.add(matched.key);
      const emailTimestamp = matched.timestamp || Date.now();
      await setState({
        activeMailProvider: MAIL_PROVIDER_AWAMAIL,
        seenAwaMailMessageKeys: [...seenKeys].slice(-200),
        lastEmailTimestamp: emailTimestamp,
      });

      await addLog(`Step ${step}: Code found: ${matched.code} (${matched.key.slice(0, 80)})`, 'ok');
      return {
        ok: true,
        code: matched.code,
        emailTimestamp,
        mailId: matched.key,
      };
    }

    if (attempt < maxAttempts) {
      await sleepWithStop(intervalMs);
    }
  }

  throw new Error(`No matching verification email found in ${AWA_MAIL_LABEL} after ${(maxAttempts * intervalMs / 1000).toFixed(0)}s.`);
}

async function fetchConfiguredMailboxEmail(options = {}) {
  const state = await getState();
  const providerOrder = getPreferredMailProviderOrder(options.provider || state.mailProvider);
  const errors = [];

  for (const provider of providerOrder) {
    try {
      const email = provider === MAIL_PROVIDER_AWAMAIL
        ? await fetchAwaMailEmail(options)
        : await fetchTempMailEmail(options);

      await setState({ activeMailProvider: provider });
      return {
        email,
        provider,
        providerLabel: getMailProviderLabel(provider),
      };
    } catch (error) {
      errors.push(`${getMailProviderLabel(provider)}: ${error.message}`);
      if (providerOrder.length > 1) {
        await addLog(`${getMailProviderLabel(provider)} unavailable, trying next provider: ${error.message}`, 'warn');
      }
    }
  }

  throw new Error(`All mailbox providers failed. ${errors.join(' | ')}`);
}

async function pollConfiguredMailboxInbox(step, payload = {}) {
  const state = await getState();
  const provider = getEffectiveMailProvider(state);
  return provider === MAIL_PROVIDER_AWAMAIL
    ? pollAwaMailInbox(step, payload)
    : pollTempMailInbox(step, payload);
}

// ============================================================
// Auto Run Flow
// ============================================================

let autoRunActive = false;
let autoRunCurrentRun = 0;
let autoRunTotalRuns = 1;

function getAutoRunStepDelay(step) {
  switch (step) {
    case 1:
    case 2:
      return 2000;
    case 3:
    case 5:
    case 6:
      return 3000;
    case 4:
    case 7:
      return 2000;
    case 8:
      return 2000;
    case 9:
      return 1000;
    default:
      return 2000;
  }
}

function getAutoResumeStep(state) {
  const statuses = state?.stepStatuses || {};
  const normalizedStatuses = {};
  for (let step = 1; step <= 9; step++) {
    normalizedStatuses[step] = statuses[step] || 'pending';
  }

  const allPending = Object.values(normalizedStatuses).every((status) => status === 'pending');
  if (allPending) return null;

  const highestCompleted = Object.entries(normalizedStatuses)
    .filter(([, status]) => status === 'completed')
    .map(([step]) => Number(step))
    .sort((a, b) => b - a)[0] || 0;

  if (highestCompleted >= 9) {
    return null;
  }

  if (highestCompleted > 0) {
    return highestCompleted + 1;
  }

  const currentStep = Number(state?.currentStep) || 0;
  const currentStatus = currentStep ? normalizedStatuses[currentStep] : null;
  if (currentStep && ['failed', 'stopped', 'running'].includes(currentStatus)) {
    return currentStep;
  }

  for (let step = 1; step <= 9; step++) {
    if (normalizedStatuses[step] !== 'completed') {
      return step;
    }
  }

  return null;
}

async function prepareStateForFreshAutoRun(run) {
  const prevState = await getState();
  const keepSettings = {
    vpsUrl: prevState.vpsUrl,
    customPassword: prevState.customPassword,
    mailProvider: normalizeMailProvider(prevState.mailProvider),
    autoRunning: true,
    autoRunCurrentRun: run,
    autoRunTotalRuns,
  };
  await resetState();
  await setState(keepSettings);
  chrome.runtime.sendMessage({ type: 'AUTO_RUN_RESET' }).catch(() => {});
  await sleepWithStop(500);
}

async function ensureAutoRunEmail(run, totalRuns) {
  let emailReady = false;

  while (!emailReady) {
    try {
      const result = await fetchConfiguredMailboxEmail({ generateNew: true });
      await addLog(`=== Run ${run}/${totalRuns} — ${result.providerLabel} ready: ${result.email} ===`, 'ok');
      emailReady = true;
      autoRunResumeMode = null;
    } catch (err) {
      await addLog(`Mailbox auto-fetch failed: ${err.message}`, 'warn');
      break;
    }
  }

  if (emailReady) return true;

  await addLog(`=== Run ${run}/${totalRuns} PAUSED: Fetch mailbox email automatically or paste manually, then continue ===`, 'warn');
  autoRunResumeMode = 'email';
  chrome.runtime.sendMessage({
    type: 'AUTO_RUN_STATUS',
    payload: { phase: 'waiting_email', currentRun: run, totalRuns },
  }).catch(() => {});

  await waitForResume();

  const resumedState = await getState();
  if (!resumedState.email) {
    await addLog('Cannot resume: no email address.', 'error');
    return false;
  }

  autoRunResumeMode = null;
  return true;
}

async function runAutoSequence(run, totalRuns, startStep) {
  const status = (phase) => ({ type: 'AUTO_RUN_STATUS', payload: { phase, currentRun: run, totalRuns } });
  chrome.runtime.sendMessage(status('running')).catch(() => {});

  if (startStep <= 2) {
    await addLog(`=== Auto Run ${run}/${totalRuns} — Phase 1: Get OAuth link & open signup ===`, 'info');
  } else {
    await addLog(`=== Auto Run ${run}/${totalRuns} — Resuming from step ${startStep} ===`, 'info');
  }

  for (let step = startStep; step <= 9; step++) {
    if (step === 3) {
      const stateBeforeEmail = await getState();
      if (!stateBeforeEmail.email) {
        const emailReady = await ensureAutoRunEmail(run, totalRuns);
        if (!emailReady) {
          throw new Error('Cannot resume auto run: no email address.');
        }
      }
      await addLog(`=== Run ${run}/${totalRuns} — Phase 2: Register, verify, login, complete ===`, 'info');
      const signupTabId = await getTabId('signup-page');
      if (signupTabId) {
        await chrome.tabs.update(signupTabId, { active: true });
      }
    }

    await executeStepAndWait(step, getAutoRunStepDelay(step));
  }
}

// Outer loop: runs the full flow N times
async function autoRunLoop(totalRuns, options = {}) {
  if (autoRunActive) {
    await addLog('Auto run already in progress', 'warn');
    return;
  }

  const { resumeExisting = false, startStep = null } = options;
  clearStopRequest();
  autoRunActive = true;
  autoRunTotalRuns = totalRuns;
  let successfulRuns = 0;
  let failedRun = null;
  const initialState = await getState();
  const startRun = resumeExisting ? Math.max(1, initialState.autoRunCurrentRun || autoRunCurrentRun || 1) : 1;
  const firstResumeStep = resumeExisting ? (startStep || getAutoResumeStep(initialState) || 1) : 1;
  successfulRuns = Math.max(0, startRun - 1);
  await setState({ autoRunning: true, autoRunCurrentRun: startRun, autoRunTotalRuns: totalRuns });

  for (let run = startRun; run <= totalRuns; run++) {
    autoRunCurrentRun = run;
    await setState({ autoRunning: true, autoRunCurrentRun: run, autoRunTotalRuns: totalRuns });
    const shouldResumeCurrentRun = resumeExisting && run === startRun;
    const runStartStep = shouldResumeCurrentRun ? firstResumeStep : 1;
    if (!shouldResumeCurrentRun) {
      await prepareStateForFreshAutoRun(run);
    }

    try {
      throwIfStopped();
      await runAutoSequence(run, totalRuns, runStartStep);

      successfulRuns = run;
      await addLog(`=== Run ${run}/${totalRuns} COMPLETE! ===`, 'ok');

    } catch (err) {
      if (isStopError(err)) {
        await addLog(`Run ${run}/${totalRuns} stopped by user`, 'warn');
      } else {
        failedRun = run;
        await addLog(`Run ${run}/${totalRuns} failed: ${err.message}`, 'error');
      }
      chrome.runtime.sendMessage(status('stopped')).catch(() => {});
      break; // Stop on error
    }
  }

  const completedRuns = successfulRuns;
  if (stopRequested) {
    await addLog(`=== Stopped after ${completedRuns}/${autoRunTotalRuns} runs ===`, 'warn');
    chrome.runtime.sendMessage({ type: 'AUTO_RUN_STATUS', payload: { phase: 'stopped', currentRun: completedRuns, totalRuns: autoRunTotalRuns } }).catch(() => {});
  } else if (failedRun !== null) {
    await addLog(`=== Failed after ${completedRuns}/${autoRunTotalRuns} completed runs ===`, 'error');
    chrome.runtime.sendMessage({ type: 'AUTO_RUN_STATUS', payload: { phase: 'stopped', currentRun: completedRuns, totalRuns: autoRunTotalRuns } }).catch(() => {});
  } else if (completedRuns >= autoRunTotalRuns) {
    await addLog(`=== All ${autoRunTotalRuns} runs completed successfully ===`, 'ok');
    chrome.runtime.sendMessage({ type: 'AUTO_RUN_STATUS', payload: { phase: 'complete', currentRun: completedRuns, totalRuns: autoRunTotalRuns } }).catch(() => {});
  } else {
    await addLog(`=== Stopped after ${completedRuns}/${autoRunTotalRuns} runs ===`, 'warn');
    chrome.runtime.sendMessage({ type: 'AUTO_RUN_STATUS', payload: { phase: 'stopped', currentRun: completedRuns, totalRuns: autoRunTotalRuns } }).catch(() => {});
  }
  autoRunActive = false;
  await setState({ autoRunning: false, autoRunCurrentRun: autoRunCurrentRun, autoRunTotalRuns: autoRunTotalRuns });
  clearStopRequest();
}

function waitForResume() {
  return new Promise((resolve, reject) => {
    throwIfStopped();
    resumeWaiter = { resolve, reject };
  });
}

async function resumeAutoRun() {
  throwIfStopped();
  if (autoRunResumeMode === 'email') {
    const state = await getState();
    if (!state.email) {
      await addLog('Cannot resume: no email address. Paste email in Side Panel first.', 'error');
      return;
    }
  }
  if (resumeWaiter) {
    resumeWaiter.resolve();
    resumeWaiter = null;
    autoRunResumeMode = null;
  }
}

// ============================================================
// Step 1: Get OAuth Link (via vps-panel.js)
// ============================================================

async function executeStep1(state) {
  if (!state.vpsUrl) {
    throw new Error('No VPS URL configured. Enter VPS address in Side Panel first.');
  }
  await addLog(`Step 1: Opening VPS panel...`);
  await reuseOrCreateTab('vps-panel', state.vpsUrl, {
    inject: ['content/utils.js', 'content/vps-panel.js'],
    reloadIfSameUrl: true,
  });

  await sendToContentScript('vps-panel', {
    type: 'EXECUTE_STEP',
    step: 1,
    source: 'background',
    payload: {},
  });
}

// ============================================================
// Step 2: Open Signup Page (Background opens tab, signup-page.js clicks Register)
// ============================================================

async function executeStep2(state) {
  if (!state.oauthUrl) {
    throw new Error('No OAuth URL. Complete step 1 first.');
  }
  await addLog(`Step 2: Opening auth URL...`);
  await reuseOrCreateTab('signup-page', state.oauthUrl);

  await sendToContentScript('signup-page', {
    type: 'EXECUTE_STEP',
    step: 2,
    source: 'background',
    payload: {},
  });
}

// ============================================================
// Step 3: Fill Email & Password (via signup-page.js)
// ============================================================

async function executeStep3(state) {
  if (!state.email) {
    throw new Error('No email address. Paste email in Side Panel first.');
  }

  const password = state.customPassword || generatePassword();
  await setPasswordState(password);

  // Save account record
  const accounts = state.accounts || [];
  accounts.push({ email: state.email, password, createdAt: new Date().toISOString() });
  await setState({ accounts });

  await addLog(
    `Step 3: Filling email ${state.email}, password ${state.customPassword ? 'customized' : 'generated'} (${password.length} chars)`
  );
  await sendToContentScript('signup-page', {
    type: 'EXECUTE_STEP',
    step: 3,
    source: 'background',
    payload: { email: state.email, password },
  });
}

// ============================================================
// Step 4: Get Signup Verification Code (Temp Mail inbox API poll, then fills in signup-page.js)
// ============================================================

function isNoMatchingEmailError(error) {
  const message = error?.message || String(error || '');
  return message.includes('No matching verification email found') || message.includes('No new matching email found');
}

async function requestVerificationEmailResend(step, clicks = 2) {
  const signupTabId = await getTabId('signup-page');
  if (!signupTabId) {
    throw new Error('Auth page tab was closed. Cannot request resend.');
  }

  await chrome.tabs.update(signupTabId, { active: true });
  const response = await sendToContentScript('signup-page', {
    type: 'RESEND_VERIFICATION_EMAIL',
    step,
    source: 'background',
    payload: { clicks },
  });

  if (response?.error) {
    throw new Error(response.error);
  }

  if (response?.stopped) {
    throw new Error(response.error || STOP_ERROR_MESSAGE);
  }

  if (!response?.ok && !response?.resent) {
    throw new Error('Resend email action did not complete.');
  }

  await addLog(`Step ${step}: Resend email requested successfully (${response.clicks || clicks} clicks)`, 'info');
}

async function pollVerificationCodeWithRetry(step, state, options) {
  const {
    filterAfterTimestamp,
    senderFilters,
    subjectFilters,
    successLogMessage,
    failureLabel,
  } = options;

  const maxResendRounds = 3;

  for (let round = 0; round <= maxResendRounds; round++) {
    const currentState = await getState();
    const providerLabel = getMailProviderLabel(getEffectiveMailProvider(currentState));
    await addLog(`Step ${step}: Polling ${providerLabel} inbox...`);

    let foundCode = null;
    try {
      const result = await pollConfiguredMailboxInbox(step, {
        filterAfterTimestamp,
        senderFilters,
        subjectFilters,
        maxAttempts: 2,
        intervalMs: 4000,
      });

      if (result?.code) {
        if (result.emailTimestamp) {
          await setState({ lastEmailTimestamp: result.emailTimestamp });
        }
        await addLog(successLogMessage(result.code), 'ok');
        foundCode = result.code;
      }
    } catch (err) {
      if (!isNoMatchingEmailError(err)) {
        throw err;
      }
    }

    if (foundCode) {
      return foundCode;
    }

    if (round === maxResendRounds) {
      throw new Error(`${failureLabel} after 3 resend rounds.`);
    }

    await addLog(`Step ${step}: No new email within 4s. Requesting resend twice (${round + 1}/${maxResendRounds})...`, 'warn');
    await requestVerificationEmailResend(step, 2);
    await humanStepDelay(500, 1100);
  }

  throw new Error(failureLabel);
}

async function executeStep4(state) {
  const code = await pollVerificationCodeWithRetry(4, state, {
    filterAfterTimestamp: state.flowStartTime || 0,
    senderFilters: ['openai', 'noreply', 'verify', 'auth', 'chatgpt'],
    subjectFilters: ['verify', 'verification', 'code', '验证', 'confirm'],
    successLogMessage: (value) => `Step 4: Got verification code: ${value}`,
    failureLabel: 'Signup verification email not received',
  });

  const signupTabId = await getTabId('signup-page');
  if (signupTabId) {
    await chrome.tabs.update(signupTabId, { active: true });
    await sendToContentScript('signup-page', {
      type: 'FILL_CODE',
      step: 4,
      source: 'background',
      payload: { code },
    });
  } else {
    throw new Error('Signup page tab was closed. Cannot fill verification code.');
  }
}

// ============================================================
// Step 5: Fill Name & Birthday (via signup-page.js)
// ============================================================

async function executeStep5(state) {
  const { firstName, lastName } = generateRandomName();
  const { year, month, day } = generateRandomBirthday();

  await addLog(`Step 5: Generated name: ${firstName} ${lastName}, Birthday: ${year}-${month}-${day}`);

  await sendToContentScript('signup-page', {
    type: 'EXECUTE_STEP',
    step: 5,
    source: 'background',
    payload: { firstName, lastName, year, month, day },
  });
}

// ============================================================
// Step 6: Login ChatGPT (Background opens tab, chatgpt.js handles login)
// ============================================================

async function executeStep6(state) {
  if (!state.oauthUrl) {
    throw new Error('No OAuth URL. Complete step 1 first.');
  }
  if (!state.email) {
    throw new Error('No email. Complete step 3 first.');
  }

  await addLog(`Step 6: Opening OAuth URL for login...`);
  // Reuse the signup-page tab — navigate it to the OAuth URL
  await reuseOrCreateTab('signup-page', state.oauthUrl);

  // signup-page.js will inject (same auth.openai.com domain) and handle login
  await sendToContentScript('signup-page', {
    type: 'EXECUTE_STEP',
    step: 6,
    source: 'background',
    payload: { email: state.email, password: state.password },
  });
}

// ============================================================
// Step 7: Get Login Verification Code (Temp Mail inbox API poll, then fills in auth page)
// ============================================================

async function executeStep7(state) {
  const code = await pollVerificationCodeWithRetry(7, state, {
    filterAfterTimestamp: state.lastEmailTimestamp || state.flowStartTime || 0,
    senderFilters: ['openai', 'noreply', 'verify', 'auth', 'chatgpt'],
    subjectFilters: ['verify', 'verification', 'code', '验证', 'confirm', 'login'],
    successLogMessage: (value) => `Step 7: Got login verification code: ${value}`,
    failureLabel: 'Login verification email not received',
  });

  const signupTabId = await getTabId('signup-page');
  if (signupTabId) {
    await chrome.tabs.update(signupTabId, { active: true });
    await sendToContentScript('signup-page', {
      type: 'FILL_CODE',
      step: 7,
      source: 'background',
      payload: { code },
    });
  } else {
    throw new Error('Auth page tab was closed. Cannot fill verification code.');
  }
}

// ============================================================
// Step 8: Complete OAuth (auto click + localhost listener)
// ============================================================

let webNavListener = null;

async function executeStep8(state) {
  if (!state.oauthUrl) {
    throw new Error('No OAuth URL. Complete step 1 first.');
  }

  await addLog('Step 8: Setting up localhost redirect listener...');

  // Register webNavigation listener (scoped to this step)
  return new Promise((resolve, reject) => {
    let resolved = false;
    let monitorTimer = null;

    const cleanupListener = () => {
      if (webNavListener) {
        chrome.webNavigation.onBeforeNavigate.removeListener(webNavListener);
        webNavListener = null;
      }
      if (monitorTimer) {
        clearInterval(monitorTimer);
        monitorTimer = null;
      }
    };

    const finalizeStep8 = async (payload = {}) => {
      if (resolved) return;
      resolved = true;
      cleanupListener();
      clearTimeout(timeout);

      if (payload.localhostUrl) {
        await setState({ localhostUrl: payload.localhostUrl, directAuthSuccess: false });
        await addLog(`Step 8: Captured localhost URL: ${payload.localhostUrl}`, 'ok');
        broadcastDataUpdate({ localhostUrl: payload.localhostUrl });
      } else if (payload.successPage) {
        await setState({ directAuthSuccess: true });
        await addLog('Step 8: Success page detected on auth tab. Treating steps 8 and 9 as completed.', 'ok');
        await setStepStatus(9, 'completed');
      }

      await setStepStatus(8, 'completed');
      notifyStepComplete(8, {
        ...payload,
        directAuthSuccess: Boolean(payload.successPage && !payload.localhostUrl),
      });
      resolve();
    };

    const timeout = setTimeout(() => {
      cleanupListener();
      reject(new Error('Localhost redirect not captured after 120s. Step 8 click may have been blocked.'));
    }, 120000);

    webNavListener = (details) => {
      if (details.url.startsWith('http://localhost')) {
        console.log(LOG_PREFIX, `Captured localhost redirect: ${details.url}`);
        finalizeStep8({ localhostUrl: details.url }).catch(reject);
      }
    };

    chrome.webNavigation.onBeforeNavigate.addListener(webNavListener);

    // After step 7, the auth page shows a consent screen ("使用 ChatGPT 登录到 Codex")
    // with a "继续" button. We locate the button in-page, then click it through
    // the debugger Input API directly.
    (async () => {
      try {
        let signupTabId = await getTabId('signup-page');
        if (signupTabId) {
          await chrome.tabs.update(signupTabId, { active: true });
          await addLog('Step 8: Switched to auth page. Preparing debugger click...');
        } else {
          signupTabId = await reuseOrCreateTab('signup-page', state.oauthUrl);
          await addLog('Step 8: Auth tab reopened. Preparing debugger click...');
        }

        const clickResult = await sendToContentScript('signup-page', {
          type: 'STEP8_FIND_AND_CLICK',
          source: 'background',
          payload: {},
        });

        if (clickResult?.error) {
          throw new Error(clickResult.error);
        }

        if (!resolved) {
          await clickWithDebugger(signupTabId, clickResult?.rect);
          await addLog('Step 8: Debugger click dispatched, waiting for redirect...');

          monitorTimer = setInterval(() => {
            if (resolved) return;

            (async () => {
              try {
                const currentTab = await chrome.tabs.get(signupTabId);
                const currentUrl = currentTab?.url || '';
                if (currentUrl.startsWith('http://localhost')) {
                  await finalizeStep8({ localhostUrl: currentUrl });
                  return;
                }

                const probe = await chrome.scripting.executeScript({
                  target: { tabId: signupTabId },
                  func: () => {
                    const bodyText = document.body?.innerText || '';
                    const headingText = Array.from(document.querySelectorAll('h1, h2')).map(el => el.textContent || '').join(' ');
                    return {
                      url: location.href,
                      successPage: /authentication successful!?/i.test(bodyText) || /authentication successful!?/i.test(headingText),
                    };
                  },
                }).catch(() => null);

                const result = probe?.[0]?.result;
                const probedUrl = result?.url || currentUrl;
                if (probedUrl.startsWith('http://localhost')) {
                  await finalizeStep8({ localhostUrl: probedUrl, successPage: Boolean(result?.successPage) });
                  return;
                }

                if (result?.successPage) {
                  await finalizeStep8({ successPage: true, localhostUrl: probedUrl.startsWith('http://localhost') ? probedUrl : null });
                }
              } catch {}
            })();
          }, 700);
        }
      } catch (err) {
        clearTimeout(timeout);
        cleanupListener();
        reject(err);
      }
    })();
  });
}

// ============================================================
// Step 9: VPS Verify (via vps-panel.js)
// ============================================================

async function executeStep9(state) {
  if (state.directAuthSuccess && !state.localhostUrl) {
    await addLog('Step 9: Skipped because step 8 already reached direct authentication success page.', 'ok');
    await setStepStatus(9, 'completed');
    notifyStepComplete(9, { skipped: true, directAuthSuccess: true });
    return;
  }

  if (!state.localhostUrl) {
    throw new Error('No localhost URL. Complete step 8 first.');
  }
  if (!state.vpsUrl) {
    throw new Error('VPS URL not set. Please enter VPS URL in the side panel.');
  }

  await addLog('Step 9: Opening VPS panel...');

  let tabId = await getTabId('vps-panel');
  const alive = tabId && await isTabAlive('vps-panel');

  if (!alive) {
    // Create new tab
    const tab = await chrome.tabs.create({ url: state.vpsUrl, active: true });
    tabId = tab.id;
    await new Promise(resolve => {
      const listener = (tid, info) => {
        if (tid === tabId && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
    });
  } else {
    await chrome.tabs.update(tabId, { active: true });
  }

  // Inject scripts directly and wait for them to be ready
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/utils.js', 'content/vps-panel.js'],
  });
  await new Promise(r => setTimeout(r, 1000));

  // Send command directly — bypass queue/ready mechanism
  await addLog(`Step 9: Filling callback URL...`);
  await chrome.tabs.sendMessage(tabId, {
    type: 'EXECUTE_STEP',
    step: 9,
    source: 'background',
    payload: { localhostUrl: state.localhostUrl },
  });
}

// ============================================================
// Open Side Panel on extension icon click
// ============================================================

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
