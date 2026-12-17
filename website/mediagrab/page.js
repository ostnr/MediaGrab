// Runs in <head> before the first paint, so the matching button is there from the start.
(() => {
  const ua = navigator.userAgent
  const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1 // iPads pose as Macs
  const browser = touchMac || /Android|iPhone|iPad|iPod|Mobile/i.test(ua) ? 'mobile'
    : /Firefox\//.test(ua) ? 'firefox'
    : /Chrome\//.test(ua) ? 'chrome' // also Edge, Brave, Opera, Vivaldi
    : 'other'
  document.documentElement.dataset.browser = browser

  document.addEventListener('DOMContentLoaded', () => {
    const status = document.querySelector('.status')
    document.querySelector('.send').addEventListener('click', async () => {
      const url = 'https://aion44.com/mediagrab'
      try {
        if (navigator.share) {
          await navigator.share({ title: 'MediaGrab', url })
        } else {
          await navigator.clipboard.writeText(url)
          status.textContent = 'Link copied.'
        }
      } catch (error) {
        // closing the share sheet is not an error
        if (error.name !== 'AbortError') status.textContent = 'Open aion44.com/mediagrab on your computer.'
      }
    })
  })
})()
