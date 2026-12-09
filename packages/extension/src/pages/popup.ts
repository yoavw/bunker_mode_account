// Read-only summary. It holds nothing and signs nothing; it only opens the wallet page.
void (async () => {
  const { lastTick } = await chrome.storage.local.get('lastTick');
  document.getElementById('s')!.textContent = lastTick ? `${lastTick.unresolved} unresolved operation(s), ${lastTick.exposed} key(s) with unresolved exposure (last check ${new Date(lastTick.at).toLocaleTimeString()})` : 'no check has run yet';
  document.getElementById('open')!.onclick = () => { void chrome.tabs.create({ url: chrome.runtime.getURL('app.html') }); };
})();
