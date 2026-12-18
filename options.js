const { defaults, normalize, changedSettings } = TableCopySettings;
const fields = [...document.querySelectorAll('[data-key]')];
const reset = document.getElementById('reset');
const status = document.getElementById('status');
let saved = defaults;
let timer;
let pending = Promise.resolve();

function showStatus(message, error = false) {
  clearTimeout(timer);
  status.textContent = message;
  status.classList.toggle('error', error);
  status.classList.add('show');
  if (!error) timer = setTimeout(() => status.classList.remove('show'), 1500);
}

function display(patch) {
  saved = normalize({ ...saved, ...patch });
  for (const field of fields) {
    const key = field.dataset.key;
    if (!(key in patch)) continue;
    if (field.type === 'checkbox') field.checked = saved[key];
    else field.value = key === 'rowEnd' && !saved[key] ? '' : saved[key];
  }
}

function save(patch) {
  pending = pending.then(async () => {
    try {
      await chrome.storage.local.set(patch);
      display(patch);
      showStatus('Saved');
    } catch (error) {
      display(saved);
      showStatus('Could not save settings. ' + error.message, true);
    }
  });
  return pending;
}

for (const field of fields) {
  field.disabled = true;
  field.addEventListener('change', () => {
    const key = field.dataset.key;
    const value = field.type === 'checkbox' ? field.checked
      : field.type === 'number' ? field.valueAsNumber : field.value;
    return save({ [key]: normalize({ [key]: value })[key] });
  });
}
reset.disabled = true;
reset.addEventListener('click', () => save({ ...defaults }));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') display(changedSettings(changes));
});

chrome.storage.local.get(Object.keys(defaults)).then(stored => {
  display(normalize(stored));
  fields.forEach(field => { field.disabled = false; });
  reset.disabled = false;
}).catch(error => showStatus('Could not read settings. Reopen Settings to try again. ' + error.message, true));

document.getElementById('shortcut-settings')?.addEventListener('click', async () => {
  try {
    await chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  } catch {
    showStatus('Open chrome://extensions/shortcuts to change the page shortcut.', true);
  }
});
