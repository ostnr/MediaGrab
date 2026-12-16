// Background message router. Runs as a service worker in Chrome (no DOM) and as an
// event page in Firefox — written to the SW constraints so it works in both.
// GIF→animated-GIF conversion needs video/canvas, so the SW fetches the
// source bytes and hands them to the content script, which encodes the GIF
// and sends the result back for download.

// running GIF conversions per tab id
const activeGifConversions = new Map()

browser.runtime.onMessage.addListener(processRequest)

function processRequest(request, sender) {
    switch (request.type) {
        case 'video':
            downloadMp4Video(request)
            break

        case 'image':
            downloadImage(request)
            break

        case 'gif':
            processGifVideo(request, sender)
            break

        case 'GIF_CONVERTED':
            saveConvertedGif(request)
            finishGifConversion(sender.tab?.id)
            break

        case 'GIF_CONVERT_FAILED':
            console.warn('[MediaGrab] GIF conversion failed:', request.error)
            saveSourceMp4AfterFailure(request)
            finishGifConversion(sender.tab?.id)
            break
    }
}

function processGifVideo({ url, readableFilename }, sender) {
    browser.storage.sync.get({
        isConvertGIF: true,
        isSaveMP4: true,
    }).then(async (items) => {
        if (items.isSaveMP4) {
            downloadMp4Video({ url, readableFilename })
        }

        if (!items.isConvertGIF) {
            return
        }

        const tabId = sender.tab?.id
        if (tabId == null) {
            console.warn('[MediaGrab] No tab for GIF conversion')
            return
        }

        beginGifConversion(tabId)

        try {
            const response = await fetch(url)
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`)
            }
            // Chrome passes messages as JSON, an ArrayBuffer would arrive empty
            const videoData = bytesToBase64(new Uint8Array(await response.arrayBuffer()))
            const filename = url.substring(url.lastIndexOf('/') + 1).split('.')[0]

            await browser.tabs.sendMessage(tabId, {
                type: 'CONVERT_GIF',
                videoData,
                filename,
                readableFilename,
                url,
            })
        } catch (error) {
            console.warn('[MediaGrab] GIF convert setup failed:', error)
            saveSourceMp4AfterFailure({ url, readableFilename })
            finishGifConversion(tabId)
        }
    })
}

function bytesToBase64(bytes) {
    // in chunks: every byte becomes a function argument, and their number is limited
    const CHUNK_SIZE = 0x8000
    let binary = ''
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE))
    }
    return btoa(binary)
}

// With the MP4 option off the GIF is the only output, so a failed conversion would
// end with no file and no visible error. Hand over the source clip instead.
function saveSourceMp4AfterFailure({ url, readableFilename }) {
    browser.storage.sync.get({ isSaveMP4: true }).then((items) => {
        if (!items.isSaveMP4) {
            downloadMp4Video({ url, readableFilename })
        }
    })
}

function saveConvertedGif({ data, filename, readableFilename }) {
    browser.storage.sync.get({
        spcificPathName: false,
        readableName: false,
    }).then((items) => {
        const gifUrl = createGifUrl(data)

        let downloadFilename = filename
        if (items.readableName) {
            downloadFilename = readableFilename
        }

        browser.downloads.download({
            url: gifUrl,
            saveAs: items.spcificPathName,
            filename: downloadFilename + '.gif',
        }).finally(() => {
            if (gifUrl.startsWith('blob:')) {
                // Revoke after the browser has had a chance to start the download.
                setTimeout(() => URL.revokeObjectURL(gifUrl), 60_000)
            }
        })
    })
}

// Chrome's service worker has no URL.createObjectURL but may download data: URLs.
// Firefox refuses those, and its event page has object URLs.
function createGifUrl(base64) {
    if (typeof URL.createObjectURL !== 'function') {
        return 'data:image/gif;base64,' + base64
    }
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    return URL.createObjectURL(new Blob([bytes], { type: 'image/gif' }))
}

function beginGifConversion(tabId) {
    activeGifConversions.set(tabId, (activeGifConversions.get(tabId) || 0) + 1)
    sendSpinnerStateMessage(tabId, false)
}

function finishGifConversion(tabId) {
    const remaining = (activeGifConversions.get(tabId) || 0) - 1
    if (remaining > 0) {
        activeGifConversions.set(tabId, remaining)
        return
    }
    activeGifConversions.delete(tabId)
    sendSpinnerStateMessage(tabId, true)
}

// Addresses the tab by id, which needs no `tabs` permission.
function sendSpinnerStateMessage(tabId, hide) {
    browser.tabs.sendMessage(tabId, { hideSpinner: hide }).catch(() => {
        // The tab may have been closed or navigated away.
    })
}
