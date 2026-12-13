const REPO = 'iamwavecut/Dexterity';

// Only offer ZIPs when the browser positively identifies a manual installation.
// Store, managed and unknown installations keep their own update mechanism.
export async function manualInstall(api) {
  try {
    const { installType } = await api.management.getSelf();
    return installType === 'development' || installType === 'sideload';
  } catch {
    return false;
  }
}

export function newer(a, b) {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff) return diff > 0;
  }
  return false;
}

export function latestZip(releases, firefox) {
  let latest = null;
  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    const version = /^v?(\d+(?:\.\d+){1,3})$/.exec(release.tag_name)?.[1];
    if (!version || (latest && !newer(version, latest.version))) continue;
    const file = `dexterity-${firefox ? 'firefox-' : ''}${version}.zip`;
    if (!release.assets?.some(a => a.name === file && a.state === 'uploaded' && a.size > 0)) continue;
    latest = { version, url: `https://github.com/${REPO}/releases/download/${release.tag_name}/${file}` };
  }
  return latest;
}

export async function setupUpdates(api, section) {
  if (!await manualInstall(api)) return;
  const manifest = api.runtime.getManifest();
  const button = section.querySelector('button');
  const message = section.querySelector('[role=status]');
  const link = section.querySelector('a');
  section.querySelector('span').textContent = `Dexterity ${manifest.version}`;
  section.hidden = false;
  button.onclick = async () => {
    button.disabled = true;
    link.hidden = true;
    link.removeAttribute('href');
    message.textContent = 'Checking GitHub releases…';
    try {
      const response = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=100`, {
        credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const latest = latestZip(await response.json(), !!manifest.sidebar_action);
      if (!latest) message.textContent = 'No stable ZIP found for this browser.';
      else if (!newer(latest.version, manifest.version)) message.textContent = 'No newer ZIP available.';
      else {
        message.textContent = `Version ${latest.version} is available.`;
        link.textContent = `Download ${manifest.sidebar_action ? 'Firefox' : 'Chromium'} ZIP`;
        link.href = latest.url;
        link.hidden = false;
      }
    } catch {
      message.textContent = 'Could not check GitHub releases. Try again later.';
    } finally {
      button.disabled = false;
    }
  };
}
