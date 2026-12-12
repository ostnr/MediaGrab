// Runs at document_start, in the same isolated world as the other content scripts —
// keep new top-level names out of the global scope (hence the blocks below).

// sessionStorage outlives reloads, so start every document with an empty media list.
// This has to happen before anything is collected: the 2026 X frontend ships the first
// posts inside the HTML itself, long before the page has finished loading.
try {
  sessionStorage.removeItem('MediaGrab');
} catch (e) {
  // storage can be unavailable (e.g. blocked site data)
}

// Server-rendered pages (2026 X frontend) carry their GraphQL responses in inline
// <script> chunks instead of fetching them, so inject.js never sees them. Read those
// chunks as the parser adds them. Most of them remove themselves right after running;
// the removed element still holds its text.
{
  const pending = new Set();
  const handled = new WeakSet();

  const collect = (script) => {
    pending.delete(script);
    if (handled.has(script) || script.src) return;
    handled.add(script);
    try {
      // extractMediasFromInlineScript / storeMedias: twitter_video_downloader.js
      storeMedias(extractMediasFromInlineScript(script.textContent));
    } catch (e) {
      console.warn('[MediaGrab] inline script scan failed', e);
    }
  };

  // A large chunk can still be streaming in when the observer fires. It is complete
  // once it ran (and removed itself) or once the parser has moved on to the next node.
  const isComplete = (script) => !script.isConnected || script.nextSibling !== null;

  const scriptObserver = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeName === 'SCRIPT' && !handled.has(node)) pending.add(node);
      }
      for (const node of record.removedNodes) {
        if (node.nodeName === 'SCRIPT') collect(node);
      }
    }
    for (const script of [...pending]) {
      if (isComplete(script)) collect(script);
    }
  });

  const finish = () => {
    scriptObserver.disconnect();
    for (const script of [...pending]) collect(script);
  };

  if (document.readyState === 'loading') {
    scriptObserver.observe(document, { childList: true, subtree: true });
    // Later navigations are client-side and load their data through fetch.
    document.addEventListener('DOMContentLoaded', finish, { once: true });
  }
}

//appends our injections to the page
const downloaderScript = document.createElement('script');
downloaderScript.src = chrome.runtime.getURL('twitter_video_downloader.js');
downloaderScript.onload = () => {
  downloaderScript.remove();

  const interceptorScript = document.createElement('script');
  interceptorScript.src = chrome.runtime.getURL('inject.js');
  interceptorScript.onload = () => interceptorScript.remove();
  (document.head || document.documentElement).appendChild(interceptorScript);
};

(document.head || document.documentElement).appendChild(downloaderScript);



//receive messages from the injected script and send them to our listeners
window.addEventListener('message', (event) => {

  //making sure we're processing only our extension and tab events
  if (event.source !== window) return;
  if (event.data?.source === 'MediaGrab' && event.data.type === 'UPDATE_SESSION_DATA') {

    //pass the events further to the main code outside
    chrome.runtime.sendMessage({
      type: 'UPDATE_SESSION_DATA',
      data: event.data.data
    });
  }
});
