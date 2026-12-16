const downloadButton = '<div class="ProfileTweet-action tva_download_action"><button class="ProfileTweet-actionButton u-textUserColorHover js-actionButton tva_js_download" type="button"><div class="IconContainer js-tooltip" data-original-title="Video Download"><span class="Icon Icon--medium tva_download_icon"></span><span class="u-hiddenVisually"></span></div></button></div>'
const progressPopup = '<div class="stream-item tva_ext_container tva_hide" aria-live="polite"><div class="tva_ext_spinner"><div class="tva_spinner"></div></div><div class="tva_ext_text_box"><p class="tva_ext_text">GIF Converting...</p></div></div>'
const downloadIcon = '<g xmlns="http://www.w3.org/2000/svg"><path d="M 21 15 L 20.98 18.51 C 20.98 19.89 19.86 21 18.48 21 L 5.5 21 C 4.11 21 3 19.88 3 18.5 L 3 15 L 5 15 L 5 18.5 C 5 18.78 5.22 19 5.5 19 L 18.48 19 C 18.76 19 18.98 18.78 18.98 18.5 L 19 15 L 21 15 Z M 12 16 L 17.7 10.3 L 16.29 8.88 L 13 12.18 L 13 2.59 L 11 2.59 L 11 12.18 L 7.7 8.88 L 6.29 10.3 L 12 16 Z" style=""/></g>'
const reactProgressPopup = '<div class="tva-react-spinner-wrapper"><div class="tva_spinner tva_spinner_old"></div><span class="css-901oao css-16my406 r-1qd0xha r-ad9z0x r-bcqeeo r-qvutc0">GIFing...</span></div>'

// classic UI: aria-modal; 2026 UI: the media viewer is a plain role="dialog"
const modalCalss = 'div[aria-modal="true"], div[role="dialog"]'

// X ships two frontends at the moment. The classic one marks its action buttons with
// data-testid, the 2026 rewrite with data-engagement-action.
const classicActionSelector = 'button[data-testid="reply"], button[data-testid="retweet"], button[data-testid="unretweet"], button[data-testid="like"], button[data-testid="unlike"], button[data-testid="bookmark"]'
const rewriteActionSelector = '[data-engagement-action]'

// 2026 UI: the Share button opens a menu that X renders into a portal at the end of
// <body>. Where the author allows it, X puts its own "Download video" entry in there,
// recognisable by its icon (the label is translated).
const shareMenuSelector = '[role="menu"]'
const shareMenuEntrySelector = '[role="menuitem"]'
const nativeDownloadIconSelector = 'svg[data-icon="icon-incoming-fill"]'
const hiddenEntryAttribute = 'data-mediagrab-hidden'
const placementAttribute = 'data-mediagrab-button'

// Server-rendered posts get their button once React has taken them over (see
// answersReactProbe). X needs a few seconds after the page load for that; a post that is
// still untouched after HYDRATION_GRACE_MS gets the button anyway. Without inject.js
// nobody can answer the question, so only wait PROBE_LOAD_GRACE_MS for it to show up.
const HYDRATION_GRACE_MS = 15000
const HYDRATION_POLL_MS = 200
const PROBE_LOAD_GRACE_MS = 1500
const scriptStartedAt = Date.now()
const waitingForReact = new Map()
let waitingForReactTimer = null
let reactProbeListening = false

const targetNode = document.body
const config = { childList: true, subtree: true }

const callback = function (mutationsList, observer) {
    for (const mutation of mutationsList) {
        if (mutation.type === 'childList') {
            mutation.addedNodes.forEach(node => {
                // one bad node must not swallow the rest of the batch
                try {
                    injectAdditionalDownloadButtons(node)
                } catch (error) {
                    console.warn('[MediaGrab] button injection failed', error)
                }
            })
        }
    }
}

const observer = new MutationObserver(callback)
observer.observe(targetNode, config)

$(document).on({
    mouseenter: function (e) {
        $(e.currentTarget).find('svg').prev().addClass('r-zv2cs0')
        $(e.currentTarget).find('svg').prev().parent().parent().removeClass('r-111h2gw')
        $(e.currentTarget).find('svg').prev().parent().parent().addClass('r-13gxpu9')
    },
    mouseleave: function (e) {
        $(e.currentTarget).find('svg').prev().removeClass('r-zv2cs0')
        $(e.currentTarget).find('svg').prev().parent().parent().addClass('r-111h2gw')
        $(e.currentTarget).find('svg').prev().parent().parent().removeClass('r-13gxpu9')
    }
}, ".tva-download-icon")

const CAPTURE_INTERVAL = 33
const PLAY_SPEED_RATE = 2.0

// Active GIF encoders keyed by source filename (content-script side; SW has no DOM).
let gifWorkerSpace = {}
let gifWorkerUrl

// Load order matters: gif_converter.js needs the jsgif globals.
const GIF_WORKER_SOURCES = [
    'jsgif/b64.js',
    'jsgif/LZWEncoder.js',
    'jsgif/NeuQuant.js',
    'jsgif/GIFEncoder.js',
    'gif_converter.js',
]

let hideViewCount = false
// Option "Download from the share menu": the download sits in X's share menu instead
// of the action bar (2026 UI only, the classic UI keeps its button).
let downloadInShareMenu = false
browser.runtime.onMessage.addListener(handleBackgroundMessage)
browser.storage.sync.get({ hideViewCount: true, downloadInShareMenu: false }).then((items) => {
    hideViewCount = items.hideViewCount
    downloadInShareMenu = items.downloadInShareMenu
    applyDownloadPlacement()
})
browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.downloadInShareMenu) {
        downloadInShareMenu = Boolean(changes.downloadInShareMenu.newValue)
        applyDownloadPlacement()
    }
})

// The buttons in the action bar are always injected and only hidden by CSS through
// this attribute, so switching the option needs no reload and no second injection
// path. An attribute rather than a class: React rewrites `class` as a whole.
function applyDownloadPlacement() {
    if (downloadInShareMenu) {
        document.documentElement.setAttribute(placementAttribute, 'menu')
    } else {
        document.documentElement.removeAttribute(placementAttribute)
    }
}

function initialize() {
    $(".tweet").each(function () {
        injectDownloadButton(this)
    })
    $("body").append(progressPopup)
    $(".tva_ext_container").css("z-index", getMaximumZindex() + 1)
}

function injectAdditionalDownloadButtons(insertedElement) {
    // text and comment nodes (the 2026 UI streams plenty of <!--$--> markers)
    if (insertedElement.nodeType !== Node.ELEMENT_NODE) {
        return
    }

    // a share menu that just opened, or entries X adds to an open one
    const menus = new Set(insertedElement.querySelectorAll(shareMenuSelector))
    const surroundingMenu = insertedElement.closest(shareMenuSelector)
    if (surroundingMenu) {
        menus.add(surroundingMenu)
    }
    menus.forEach(handleShareMenu)

    const tweets = $(insertedElement).find('article')

    if (tweets.length) {
        tweets.each((index, element) => {
            analysisDom(element)
        })

        // A media viewer that arrives in one piece has its own action bar next to
        // the posts of its sidebar.
        $(insertedElement).find(modalCalss).addBack(modalCalss).each((index, element) => {
            injectModalDownloadButtonIfMedia(element)
        })
    } else {
        analysisDom(insertedElement)
    }

    $(insertedElement).find('.AdaptiveMedia-video').each(function () {
        injectDownloadButton(this)
    })
}

// Posts that were already in the document when this script started. The classic UI
// renders everything later (the observer catches that); the 2026 UI delivers the
// first posts as server-rendered HTML.
function injectInitialDownloadButtons() {
    $('article').each((index, element) => {
        analysisDom(element)
    })
    $(modalCalss).each((index, element) => {
        injectModalDownloadButtonIfMedia(element)
    })
}

function injectModalDownloadButtonIfMedia(modalElement) {
    if (hasMedia(modalElement)) {
        injectReactModalDownloadButton($(modalElement))
    }
}

function hasMedia(element) {
    const isImage = element.outerHTML.includes('pbs.twimg.com/media')
    const isVideo = $(element).html().includes('video')

    return isImage || isVideo
}

function analysisDom(content) {
    if (hideViewCount) {
        removeStatIcon(content)
    }

    if (hasMedia(content)) {
        injectReactDownloadButton(content)
    }
}

// The action bar is the role="group" that holds the reply/retweet/like buttons.
// Picking it by its action buttons is far more robust than relying on "the last
// group", which breaks on quoted tweets, cards and other nested groups (the 2026 UI
// also wraps every video in a role="group").
// A media viewer holds its own bar plus the bars of the posts in its sidebar;
// `preferOutsideArticles` asks for the viewer's own one.
function findActionBar(scope, preferOutsideArticles) {
    const actionSelector = `${classicActionSelector}, ${rewriteActionSelector}`
    const bars = $(scope).find('div[role="group"]').toArray()
        .filter(groupElement => $(groupElement).find(actionSelector).length)

    if (preferOutsideArticles) {
        const ownBar = bars.find(groupElement => !groupElement.closest('article'))
        if (ownBar) {
            return $(ownBar)
        }
    }

    return bars.length ? $(bars[0]) : $()
}

// Server-rendered posts (2026 UI) are plain HTML until React hydrates them. An extra
// node inside them before that point is a hydration mismatch: React drops the server
// markup and renders the whole section again. So wait until React owns the bar.
// Its markers live in the page's JS world, which a content script cannot see, so
// inject.js answers this event through preventDefault(): for an element when React
// owns it, for the document as soon as inject.js is loaded. Client-rendered bars (the
// whole classic UI, and the 2026 UI after the first load) are owned from the start.
function answersReactProbe(target) {
    return !target.dispatchEvent(new CustomEvent('mediagrab:probe', { cancelable: true }))
}

function isReactProbeListening() {
    if (!reactProbeListening) {
        reactProbeListening = answersReactProbe(document)
    }
    return reactProbeListening
}

function mayInjectInto(barElement, waitingSince) {
    if (answersReactProbe(barElement)) {
        return true
    }

    const now = Date.now()
    if (!isReactProbeListening()) {
        // inject.js is not there (yet): do not hold every button back for an answer
        // that is not going to come
        return now - scriptStartedAt > PROBE_LOAD_GRACE_MS
    }
    return now - waitingSince > HYDRATION_GRACE_MS
}

function retryWaitingInjections() {
    waitingForReactTimer = null

    for (const [scopeElement, job] of [...waitingForReact]) {
        if (!scopeElement.isConnected) {
            waitingForReact.delete(scopeElement)
            continue
        }
        injectActionBarDownloadButton($(scopeElement), job.tweetSelector, job.markerClass, job.preferOutsideArticles)
    }

    if (waitingForReact.size && waitingForReactTimer === null) {
        waitingForReactTimer = setTimeout(retryWaitingInjections, HYDRATION_POLL_MS)
    }
}

// Prefer a non-disabled action item as the clone source. When comments are
// disabled, the reply button (usually first) is greyed out via X's CSS; cloning
// it made our download button look disabled even though it still worked.
function pickTemplateItem(group) {
    const items = group.children('div')
    if (!items.length) {
        return $()
    }

    // Only neutral (inactive) states — unlike/unretweet carry red/green accent
    // colors that would make the download icon look "active".
    const preferredTestids = ['like', 'retweet', 'bookmark']
    for (const testid of preferredTestids) {
        const button = group.find(`button[data-testid="${testid}"]`).get(0)
        if (!button) {
            continue
        }
        const item = items.filter((_i, el) => el.contains(button)).first()
        if (item.length) {
            return item
        }
    }

    // Fall back to the first item whose button is not disabled.
    for (const el of items.toArray()) {
        const button = el.querySelector('button')
        if (!button) {
            continue
        }
        if (button.disabled || button.getAttribute('aria-disabled') === 'true') {
            continue
        }
        return $(el)
    }

    return items.first()
}

// Build our download button by cloning a real X action item, so we inherit X's
// exact markup and CSS classes instead of hardcoding class names that rot on every
// redesign. The original (template) is never mutated, which keeps the neighbouring
// buttons (reply/retweet/like/share) intact.
function buildDownloadButton(templateItem, tweetSelector) {
    const download = templateItem.clone()
    download.addClass('tva-download-icon')

    // drop any like/retweet counters carried over from the template
    download.find('span').remove()

    const button = download.find('button')
    // Strip disabled state thoroughly (attrs alone are not enough for some clones).
    button.removeAttr('aria-disabled').removeAttr('disabled').removeAttr('tabindex')
    button.prop('disabled', false)
    button.attr('data-testid', 'download').attr('aria-label', 'Media Download')
    download.children('div:first-child').attr('aria-label', 'Media Download')
        .removeAttr('aria-disabled')

    const svg = download.find('svg').first()
    svg.attr('viewBox', '0 0 24 24').html(downloadIcon)

    // pass the selector as jQuery event data (read back as event.data)
    download.click(tweetSelector, downloadMediaObject)

    return download
}

// 2026 UI. The Share item is the only icon-only button in the bar, so it is the
// closest match for ours; cloning it keeps X's sizing and hover styling.
// Returns { download, anchor } — the button and the element it goes in front of.
function buildRewriteDownloadButton(group, tweetSelector) {
    const actions = group.find(rewriteActionSelector)
    const shareItem = actions.filter('[data-engagement-action="share"]').last()
    const anchor = shareItem.length ? shareItem : actions.last()
    const templateButton = anchor.is('button') ? anchor : anchor.find('button').first()
    if (!templateButton.length) {
        return null
    }

    const download = templateButton.clone()
    // cut every tie to X's own share menu, tooltip and pressed/disabled states
    const inheritedAttributes = [
        'id', 'data-engagement-action', 'data-slot', 'data-base-ui-tooltip-trigger',
        'data-popup-open', 'data-pressed', 'aria-haspopup', 'aria-expanded',
        'aria-controls', 'aria-describedby', 'aria-pressed', 'aria-disabled', 'disabled',
    ]
    inheritedAttributes.forEach(name => download.removeAttr(name))
    download.attr({ type: 'button', 'data-testid': 'download', 'aria-label': 'Media Download' })
    // tva-rewrite-download: hidden while the download lives in the share menu
    download.addClass('tva-download-icon tva-rewrite-download')

    const svg = download.find('svg').first()
    // counters, in case the template was not the Share button
    svg.nextAll().remove()
    svg.attr({ viewBox: '0 0 24 24', fill: 'currentColor' }).html(downloadIcon)

    // pass the selector as jQuery event data (read back as event.data)
    download.click(tweetSelector, downloadMediaObject)

    return { download, anchor }
}

function injectActionBarDownloadButton(scope, tweetSelector, markerClass, preferOutsideArticles) {
    const scopeElement = $(scope).get(0)
    if (!scopeElement) {
        return
    }

    const group = findActionBar(scope, preferOutsideArticles)
    if (!group.length || group.find('.tva-download-icon').length) {
        waitingForReact.delete(scopeElement)
        return
    }

    const waiting = waitingForReact.get(scopeElement)
    if (!mayInjectInto(group.get(0), waiting ? waiting.since : Date.now())) {
        if (!waiting) {
            waitingForReact.set(scopeElement, { tweetSelector, markerClass, preferOutsideArticles, since: Date.now() })
        }
        if (waitingForReactTimer === null) {
            waitingForReactTimer = setTimeout(retryWaitingInjections, HYDRATION_POLL_MS)
        }
        return
    }
    waitingForReact.delete(scopeElement)

    if (group.find(rewriteActionSelector).length) {
        const built = buildRewriteDownloadButton(group, tweetSelector)
        if (!built) {
            return
        }
        if (markerClass) {
            built.download.addClass(markerClass)
        }
        built.anchor.before(built.download)
        return
    }

    const template = pickTemplateItem(group)
    if (!template.length) {
        return
    }

    const download = buildDownloadButton(template, tweetSelector)
    if (markerClass) {
        download.addClass(markerClass)
    }

    // Anchor our button right before the Share item so the order is identical
    // for photos and videos. Inserting before "the last div" is unreliable: on
    // video posts X renders an extra/non-div item in the bar, which pushed the
    // last div back to bookmark and made our button land in a different spot.
    const allItems = group.children()
    const shareItem = allItems.filter((_i, el) => {
        if (el.querySelector('button[data-testid="share"]')) {
            return true
        }
        // case-insensitive aria-label match in plain JS: jQuery/Sizzle throws on
        // the CSS `i` flag (e.g. [aria-label*="Share" i]), which would break the
        // whole injection and remove the button entirely.
        return Array.from(el.querySelectorAll('button')).some(button => {
            const label = (button.getAttribute('aria-label') || '').toLowerCase()
            return label.includes('share') || label.includes('teilen')
        })
    }).first()
    const anchor = shareItem.length ? shareItem : allItems.last()
    anchor.before(download)
}

function injectReactModalDownloadButton(modal) {
    injectActionBarDownloadButton(modal, modalCalss, 'tva-modal-download-icon', true)
}

// 2026 UI. Keeps the share menu of a post down to one download entry: X's own
// "Download video" goes, and with the option "Download from the share menu" ours
// takes its place (on every post with media, not only where the author allows it).
// Menus are rendered on the client when they open, so there is no hydration to wait
// for. The classic UI does not link its menus to the button that opened them and is
// left alone.
function handleShareMenu(menuElement) {
    const post = findShareMenuPost(menuElement)
    if (!post) {
        return
    }

    const postId = extractMainTweetId(post)
    if (!postId) {
        return
    }

    // Without media of our own to offer, X's entry is the only download there is.
    const { ownMedia, quotedMedia } = findCollectedMedia(postId)
    if (!ownMedia.length && !quotedMedia.length) {
        return
    }

    // X's entry only goes once ours is in place: in the menu or in the action bar.
    const nativeSlots = findNativeDownloadSlots(menuElement)
    const hasOurDownload = downloadInShareMenu
        ? injectShareMenuDownloadEntry(menuElement, post, nativeSlots[0])
        : hasActionBarDownloadButton(post)
    if (hasOurDownload) {
        // hidden through an attribute and not removed: the entries belong to React
        nativeSlots.forEach(slot => slot.setAttribute(hiddenEntryAttribute, ''))
    }
}

function hasActionBarDownloadButton(post) {
    return findActionBar(post, !post.matches('article')).find('.tva-download-icon').length > 0
}

// The menu names the button that opened it. Returns that button's post: the <article>
// or, for the media viewer's own action bar, the dialog.
function findShareMenuPost(menuElement) {
    const trigger = document.getElementById(menuElement.getAttribute('aria-labelledby') || '')
    if (!trigger || !trigger.matches('[data-engagement-action="share"]')) {
        return null
    }
    return trigger.closest('article') || trigger.closest(modalCalss)
}

// X wraps every entry in an element of its own; that wrapper is what gets hidden or
// cloned. Falls back to the entry itself if the wrappers ever go away.
function shareMenuEntrySlot(entry, menuElement) {
    const parent = entry.parentElement
    const isWrapper = parent && parent !== menuElement && menuElement.contains(parent)
        && parent.children.length === 1
    return isWrapper ? parent : entry
}

function findNativeDownloadSlots(menuElement) {
    const slots = []
    menuElement.querySelectorAll(nativeDownloadIconSelector).forEach(icon => {
        const entry = icon.closest(shareMenuEntrySelector)
        if (entry && !entry.closest('.tva-menu-download')) {
            slots.push(shareMenuEntrySlot(entry, menuElement))
        }
    })
    return slots
}

// Our entry is a clone of one of X's, so it inherits the markup and classes. It goes
// where X's download entry is (or would be: at the end). Returns whether the menu has
// our entry.
function injectShareMenuDownloadEntry(menuElement, post, nativeSlot) {
    if (menuElement.querySelector('.tva-menu-download')) {
        return true
    }

    const entries = Array.from(menuElement.querySelectorAll(shareMenuEntrySelector))
    // a plain action as the template: no submenu, not disabled
    const template = entries.filter(entry => !entry.hasAttribute('aria-haspopup')
        && !entry.hasAttribute('data-disabled')
        && entry.getAttribute('aria-disabled') !== 'true').pop()
    if (!template) {
        return false
    }

    const slot = shareMenuEntrySlot(template, menuElement).cloneNode(true)
    const entry = slot.matches(shareMenuEntrySelector) ? slot : slot.querySelector(shareMenuEntrySelector)
    slot.classList.add('tva-menu-download')
    // the template may be X's download entry, hidden when the menu was handled before
    slot.removeAttribute(hiddenEntryAttribute)
    // cut every tie to X's own entry and its highlight state
    const inheritedAttributes = ['id', 'data-highlighted', 'aria-describedby', 'aria-controls']
    inheritedAttributes.forEach(name => entry.removeAttribute(name))
    entry.setAttribute('data-testid', 'download')

    setShareMenuEntryLabel(entry, 'Download media')

    // same icon as the button in the action bar; data-icon would mark it as X's entry
    $(entry).find('svg').first().removeAttr('data-icon').attr('viewBox', '0 0 24 24').html(downloadIcon)

    // X only paints the hover background on the entry its menu marks as highlighted
    entry.addEventListener('mouseenter', () => entry.setAttribute('data-highlighted', ''))
    entry.addEventListener('mouseleave', () => entry.removeAttribute('data-highlighted'))

    const download = (event) => {
        event.preventDefault()
        event.stopPropagation()
        downloadPostMedia(post)
        closeShareMenu(menuElement)
    }
    entry.addEventListener('click', download)
    entry.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            download(event)
        }
    })

    const lastSlot = shareMenuEntrySlot(entries[entries.length - 1], menuElement)
    const anchor = nativeSlot || lastSlot
    anchor.after(slot)
    return true
}

// Replaces the label and drops any further text (a hint, a shortcut).
function setShareMenuEntryLabel(entry, label) {
    const walker = document.createTreeWalker(entry, NodeFilter.SHOW_TEXT)
    const textNodes = []
    while (walker.nextNode()) {
        textNodes.push(walker.currentNode)
    }

    let labelled = false
    textNodes.forEach(node => {
        if (!node.nodeValue.trim()) {
            return
        }
        if (labelled) {
            node.remove()
            return
        }
        node.nodeValue = label
        labelled = true
    })

    if (!labelled) {
        entry.append(label)
    }
}

// The menu closes on Escape like for a key press of the user. A click on our entry
// does not close it by itself: the entry is not one of the menu's own.
function closeShareMenu(menuElement) {
    menuElement.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true,
    }))
}

function removeStatIcon(content) {
    const tweet = $(content).closest('article')
    const iconsGroups = tweet.find('div[role="group"]')
    const dateStatLabel = tweet.find('div.css-1dbjc4n.r-1d09ksm.r-1471scf.r-18u37iz.r-1wbh5a2')

    for (const groupElement of iconsGroups) {
        const group = $(groupElement)
        const statIcon = group.find('path[d="M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z"]')
        statIcon.parents('div.css-1dbjc4n.r-18u37iz.r-1h0z5md').remove()
    }

    if (dateStatLabel.length > 0) {
        dateStatLabel.children('div.r-1q142lx.r-s1qlax').remove()
        dateStatLabel.children('div.r-1nao33i').remove()
    }
}

function injectReactDownloadButton(target) {
    var tweet = $(target).closest('article')

    if (!tweet.length) {
        const modal = $(target).closest(modalCalss)
        injectReactModalDownloadButton(modal)
        return
    }

    injectActionBarDownloadButton(tweet, 'article')
}

function injectDownloadButton(target) {
    var tweet = $(target).closest('.tweet')
    if (!isVideoExist(tweet)) {
        return
    }

    if (isVideoDownloadButton(tweet)) {
        return
    }

    var favIcon = $(tweet).find('div.ProfileTweet-action--favorite')[0]
    $(favIcon).after(downloadButton)
    $(favIcon).siblings(".tva_download_action").find('button.tva_js_download').click('.tweet', downloadMediaObject)
}

async function downloadMediaObject(event) {

    event.stopPropagation()
    event.preventDefault()

    const tweetSelector = event.data

    await downloadPostMedia($(event.currentTarget).closest(tweetSelector))
}

// The media collected for a post. When a post quotes another post that also has
// media, the quoted media is tagged with `referencedBy === postId`.
function findCollectedMedia(postId) {
    const sessionData = JSON.parse(sessionStorage.getItem('MediaGrab') || '[]')

    return {
        ownMedia: sessionData.filter(media => media.tweetId === postId),
        quotedMedia: sessionData.filter(media => media.referencedBy === postId),
    }
}

// `tweet`: the post's <article> or the media viewer's dialog, as element or jQuery.
async function downloadPostMedia(tweet) {
    const mainTweetId = extractMainTweetId(tweet);
    if (!mainTweetId) {
        console.warn('[MediaGrab] could not tell which post this button belongs to')
        return
    }

    const { ownMedia, quotedMedia } = findCollectedMedia(mainTweetId)

    const { downloadQuotedMedia } = await browser.storage.sync.get({ downloadQuotedMedia: false });

    // The "downloadQuotedMedia" option only governs grabbing the quoted media *in
    // addition to* the post's own media. When the post has no media of its own (a
    // pure quote-tweet), the quoted media is the only thing to download, so we
    // always include it — otherwise the button would silently do nothing.
    const includeQuoted = downloadQuotedMedia || ownMedia.length === 0;
    const relatedMedia = includeQuoted ? [...ownMedia, ...quotedMedia] : ownMedia;

    //guard against duplicate entries that may still have accumulated in session storage so
    //a single click never downloads the same media more than once
    const sent = new Set();
    relatedMedia.forEach(media => {
        const key = media.mediaKey || media.url;
        if (sent.has(key)) {
            return;
        }
        sent.add(key);
        browser.runtime.sendMessage(media);
    });
}

function extractMainTweetId(articleElem) {
    var domElem = articleElem instanceof jQuery ? articleElem.get(0) : articleElem;
    if (!domElem) return null;

    // classic UI: the post's permalink wraps its <time>
    var links = domElem.querySelectorAll('a[href*="/status/"]');
    for (const link of links) {
      if (link.querySelector('time')) {
        const match = link.href.match(/status\/(\d+)/);
        if (match) return match[1];
      }
    }

    return extractRewriteTweetId(domElem);
}

// 2026 UI: no <time> element any more. `scope` is the post's <article> or, for the
// media viewer's own action bar, the dialog.
function extractRewriteTweetId(scope) {
    const idOf = (path) => {
        const match = (path || '').match(/\/status\/(\d+)/)
        return match ? match[1] : null
    }
    const article = scope.matches('article') ? scope : null

    // Posts in a timeline or reply thread sit in a wrapper that carries the permalink.
    if (article) {
        const wrapper = article.closest('[data-href*="/status/"]')
        if (wrapper) {
            return idOf(wrapper.getAttribute('data-href'))
        }
    }

    // Skip links that belong to another post: a quoted post is a nested <article>,
    // and for the viewer's bar every <article> is a post of the sidebar.
    const ownLinks = Array.from(scope.querySelectorAll('a[href*="/status/"]'))
        .filter(link => article ? link.closest('article') === article : !link.closest('article'))

    // the post's "Views" link
    const analytics = ownLinks.find(link => /\/status\/\d+\/analytics\/?$/.test(link.pathname))
    if (analytics) {
        return idOf(analytics.pathname)
    }

    // The timestamp. A video embedded from another post links to that post from
    // inside the media's role="group", so leave those out.
    const permalink = ownLinks.find(link => /^\/[^/]+\/status\/\d+\/?$/.test(link.pathname)
        && !link.closest('[role="group"]')
        && link.getAttribute('aria-hidden') !== 'true')
    if (permalink) {
        return idOf(permalink.pathname)
    }

    // Focal post and media viewer: the address bar names the post. Only trusted in
    // the 2026 UI, where every other post has been matched by its wrapper above.
    if (scope.querySelector(rewriteActionSelector)) {
        return idOf(location.pathname)
    }
    return null
}

function handleBackgroundMessage(request) {
    if (request.type === 'CONVERT_GIF') {
        convertGif(request)
        return
    }

    if (request.type === 'UPDATE_SESSION_DATA') {
        const currentData = JSON.parse(sessionStorage.getItem('MediaGrab') || '[]')
        const mergedArray = [...currentData, ...request.data]
        sessionStorage.setItem('MediaGrab', JSON.stringify(mergedArray))
        return
    }

    if (request.hideSpinner !== undefined) {
        toggleReactProgressPopup(request)
    }
}

// Service workers cannot use <video>/<canvas>, so the SW fetches the MP4 bytes (sent
// here as base64) and the content script encodes them to an animated GIF.
async function convertGif({ videoData, filename, readableFilename, url }) {
    const job = { filename, readableFilename, url, failed: false }
    let blobUrl
    try {
        const bytes = Uint8Array.from(atob(videoData), (c) => c.charCodeAt(0))
        const blob = new Blob([bytes], { type: 'video/mp4' })
        blobUrl = URL.createObjectURL(blob)
        const worker = await createGifWorker(job, blobUrl)
        const canvas = document.createElement('canvas')
        const context = canvas.getContext('2d')
        const video = document.createElement('video')

        video.src = blobUrl
        video.muted = true
        video.playsInline = true
        video.playbackRate = PLAY_SPEED_RATE
        video.preload = 'auto'

        video.onerror = () => {
            failGifConversion(job, 'video element failed to load')
        }

        video.addEventListener('canplaythrough', () => {
            canvas.width = video.videoWidth
            canvas.height = video.videoHeight
            captureGifVideo(job, context, video, worker)
        }, { once: true })
    } catch (error) {
        if (blobUrl) {
            URL.revokeObjectURL(blobUrl)
        }
        failGifConversion(job, error)
    }
}

// X's CSP is `worker-src 'self' blob: ...`, which applies to workers started from a
// content script and blocks extension URLs. A blob: worker is allowed, but it cannot
// importScripts relative paths, so all encoder sources go into a single blob.
async function getGifWorkerUrl() {
    if (!gifWorkerUrl) {
        const sources = await Promise.all(GIF_WORKER_SOURCES.map(async (file) => {
            const response = await fetch(browser.runtime.getURL(file))
            return response.text()
        }))
        gifWorkerUrl = URL.createObjectURL(new Blob([sources.join('\n')], { type: 'text/javascript' }))
    }
    return gifWorkerUrl
}

async function createGifWorker(job, blobUrl) {
    const worker = new Worker(await getGifWorkerUrl())
    gifWorkerSpace[job.filename] = { worker, blobUrl }

    worker.onmessage = (event) => {
        browser.runtime.sendMessage({
            type: 'GIF_CONVERTED',
            data: event.data,
            filename: job.filename,
            readableFilename: job.readableFilename,
        }).catch(() => {})

        cleanupGifWorker(job.filename)
    }

    worker.onerror = (event) => {
        failGifConversion(job, event.message || 'worker error')
    }

    return worker
}

function failGifConversion(job, error) {
    // The worker and the video can both report an error for the same job.
    if (job.failed) {
        return
    }
    job.failed = true

    cleanupGifWorker(job.filename)
    browser.runtime.sendMessage({
        type: 'GIF_CONVERT_FAILED',
        error: String(error),
        url: job.url,
        readableFilename: job.readableFilename,
    }).catch(() => {})
}

function cleanupGifWorker(filename) {
    const entry = gifWorkerSpace[filename]
    if (!entry) {
        return
    }
    entry.worker.terminate()
    if (entry.blobUrl) {
        URL.revokeObjectURL(entry.blobUrl)
    }
    delete gifWorkerSpace[filename]
}

async function captureGifVideo(job, context, video, worker) {
    worker.postMessage({
        delay: CAPTURE_INTERVAL * PLAY_SPEED_RATE,
        w: video.videoWidth,
        h: video.videoHeight,
    })

    try {
        await video.play()
        // A video that errors mid-playback never reaches `ended`, so also stop on failure.
        while (!video.ended && !job.failed) {
            context.drawImage(video, 0, 0, video.videoWidth, video.videoHeight)
            const imageData = context.getImageData(0, 0, video.videoWidth, video.videoHeight)
            worker.postMessage({ frame: imageData })
            await sleep(CAPTURE_INTERVAL)
        }
        worker.postMessage({})
    } catch (error) {
        failGifConversion(job, error)
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function toggleReactProgressPopup(request) {
    if (!$(".tweet").length) {
        let spinner = $('.tva-react-spinner-wrapper')
        if (request.hideSpinner) {
            if (spinner.length) {
                spinner.remove()
            }
        } else {
            if (!spinner.length) {
                const header = $('.css-1dbjc4n.r-16y2uox.r-1wbh5a2.r-1pi2tsx.r-1777fci h2:first-child ')
                if (header.length) {
                    header.append($(reactProgressPopup))
                } else {
                    // 2026 UI (or a changed header): show it as a floating badge
                    $('body').append($(reactProgressPopup).addClass('tva-react-spinner-floating'))
                }
            }
        }
    } else {
        if (request.hideSpinner) {
            $(".tva_ext_container").addClass("tva_hide")
        } else {
            $(".tva_ext_container").removeClass("tva_hide")
        }
    }
}

function getMaximumZindex() {
    function intOrNaN(x) {
        return /^\d+$/.test(x) ? +x : NaN
    }

    let maxZ = 0
    $('div').each((element, index) => {
        try {
            var indexCurrent = intOrNaN($(element).css("z-index"))
            if (indexCurrent > maxZ) {
                maxZ = indexCurrent
            }
        } catch {

        }
    })
    return maxZ
}

function isVideoExist(target) {
    return $(target).find('.AdaptiveMedia-video')[0]
}

function isVideoDownloadButton(target) {
    return $(target).find('button.tva_js_download')[0]
}

// The media list in sessionStorage is reset by content.js at document_start. It used
// to be cleared here on `pageshow`, which is too late for server-rendered pages: their
// media is collected while the HTML is still loading.

injectInitialDownloadButtons()