let readableNameList = {}
const fileNameRegex = /([\w,\s-.]+\.[A-Za-z]{2,4}$)/

function chromeDownloadRenamer(item, suggest) {
    if (!item.byExtensionId || item.byExtensionId !== chrome.runtime.id) {
        return
    }

    if (!Object.keys(readableNameList).length) {
        return
    }

    let result = fileNameRegex.exec(item.filename)
    const filename = result[1]
    const suggestFilename = readableNameList[filename] || item.filename
    const replacedFilePath = item.filename.replace(fileNameRegex, suggestFilename)
    delete readableNameList[filename]

    suggest({ filename: replacedFilePath, conflictAction: "uniquify" })

    if (!Object.keys(readableNameList).length) {
        chrome.downloads.onDeterminingFilename.removeListener(chromeDownloadRenamer)
    }
}

function processGifVideo({ url, readableFilename }) {
    browser.storage.sync.get({
        isConvertGIF: true,
        isSaveMP4: true,
    }).then((items) => {
        if (items.isConvertGIF) {
            convertGif(url, readableFilename)
        }

        if (items.isSaveMP4) {
            downloadMp4Video({ url, readableFilename })
        }
    })
}

const sortByBitrate = (a, b) => {
    const bitrateA = a.bitrate || 0;
    const bitrateB = b.bitrate || 0;

    return bitrateB - bitrateA;
}

function getMaximumBitrate(videoSources) {
    videoSources.sort(sortByBitrate)
    return videoSources[0]['url']
}

function refineImageSourceParams(src) {
    const url = new URL(src);
    const searchParams = new URLSearchParams(url);
    searchParams.set('name', 'orig')
    url.search = searchParams

    return url.toString()
}

// A post carries its media in one of two places, depending on which X frontend
// produced the GraphQL response:
//   - classic UI:   tweet.legacy.extended_entities.media  (id in legacy.id_str)
//   - 2026 rewrite: tweet.media_entities2                 (id in rest_id)
function tweetMediaList(node) {
    const classicMedia = node.legacy?.extended_entities?.media
    if (Array.isArray(classicMedia) && classicMedia.length) {
        return classicMedia
    }
    if (Array.isArray(node.media_entities2) && node.media_entities2.length) {
        return node.media_entities2
    }
    return null
}

// Walks a parsed GraphQL response and returns every post that has media, as
// { tweet, tweetId, media, referencedBy }. Posts are recognised by their shape
// instead of by how deep they sit in the response, so timelines, post details and
// both schemas go through the same code. `referencedBy` is the id of the quoting
// post when the media belongs to a quoted post.
function findTweetsWithMedia(root) {
    const results = []
    const seen = new WeakSet()

    function visit(node, quotedBy) {
        if (!node || typeof node !== 'object' || seen.has(node)) {
            return
        }
        seen.add(node)

        if (Array.isArray(node)) {
            for (const item of node) {
                visit(item, quotedBy)
            }
            return
        }

        const tweetId = node.legacy?.id_str || node.rest_id
        const media = tweetMediaList(node)
        if (media && tweetId) {
            results.push({ tweet: node, tweetId, media, referencedBy: quotedBy })
        }

        for (const [key, value] of Object.entries(node)) {
            // classic: quoted_status_result; rewrite: quoted_tweet_results, plus
            // nested_quoted_tweet_results on a quoted post that quotes another one
            const isQuote = key === 'quoted_status_result'
                || key === 'quoted_tweet_results'
                || key === 'nested_quoted_tweet_results'
            visit(value, isQuote && tweetId ? tweetId : quotedBy)
        }
    }

    visit(root, undefined)
    return results
}

// A key that names the same media item in every response it shows up in.
// The classic schema has media_key. The rewrite has none, and its numeric id_str is
// missing from some responses (the media viewer's), which stored — and downloaded —
// the same photo twice. Its poster/photo url is there every time, so use that.
function mediaIdentity(item) {
    if (item.media_key) {
        return item.media_key
    }
    try {
        return new URL(item.media_url_https).pathname.replace(/\.\w+$/, '')
    } catch (e) {
        return item.id_str
    }
}

function extractMedias(tweets) {
    const medias = []

    tweets.forEach(({ tweet, tweetId, media, referencedBy }) => {
        const user = tweet.core?.user_results?.result
        const screenName = user?.core?.screen_name || user?.legacy?.screen_name || 'unknown'

        media.forEach((item, index) => {
            let url, type
            if (item.type === 'photo') {
                type = 'image'
                url = item.media_url_https && refineImageSourceParams(item.media_url_https)
            } else if (item.type === 'video' || item.type === 'animated_gif') {
                type = item.type === 'video' ? 'video' : 'gif'
                const variants = item.video_info?.variants
                url = variants?.length ? getMaximumBitrate(variants) : null
            }

            // unknown type or media without a usable source (e.g. withheld video)
            if (!url) {
                return
            }

            medias.push({
                type,
                url,
                mediaKey: mediaIdentity(item),
                readableFilename: media.length === 1
                    ? `${screenName}-${tweetId}`
                    : `${screenName}-${tweetId}-${index + 1}`,
                tweetId,
                referencedBy
            })
        })
    })

    return medias
}

// Merges freshly seen media into the list kept in sessionStorage.
//
// Twitter serves the same media across several responses (timeline, TweetDetail,
// modal) with slightly different variant urls (e.g. different ?tag=). Deduplicating
// on the resolved url therefore lets the same clip slip in multiple times, which made
// a single download produce several files (some pointing at a stale/lower quality
// variant). The media key is stable across all responses, so use it as the primary key
// and only fall back to the url when it is missing.
// The media key alone is not enough though: a reposted clip (shared via its /video/1
// link) keeps the original key in every post that reuses it, and a quoted post shows up
// once per quoting post. Keying on it only let the last of those overwrite the others,
// so the button on the original post found nothing to download. Scope the key to the
// post (and the quoting post) it was seen in.
function deduplicateMedia(existing, incoming) {
    const keyOf = m => [m.tweetId, m.referencedBy, m.mediaKey || m.url].join('|')

    // newest occurrence wins so the freshest variant url replaces any stale one
    const byKey = new Map()
    for (const m of existing) byKey.set(keyOf(m), m)
    for (const m of incoming) byKey.set(keyOf(m), m)

    return [...byKey.values()]
}

// Parses one GraphQL response body and returns the media found in it.
function extractMediasFromResponseText(text) {
    // every media entry has a media_url_https (videos use it for the poster)
    if (!text || !text.includes('media_url_https')) {
        return []
    }
    return extractMedias(findTweetsWithMedia(JSON.parse(text)))
}

// X's 2026 web app renders posts on the server. The GraphQL responses then do not
// arrive through fetch/XHR but as string literals inside inline <script> chunks:
//
//     ($R=>$R[49].next($R[50]={kind:1,...,result:$R[51]={kind:0,value:"{\"data\":{...}}"}}))($R["tsr"])
//
// Returns the media of every such embedded response. Nothing is evaluated: the
// literals are located by their `"{\"` opening and decoded with JSON.parse.
function extractMediasFromInlineScript(text) {
    const medias = []
    if (!text || !text.includes('media_url_https')) {
        return medias
    }

    const opening = '"{\\"'
    let start = text.indexOf(opening)
    while (start !== -1) {
        // find the closing quote, skipping escaped characters
        let end = start + 1
        while (end < text.length) {
            const code = text.charCodeAt(end)
            if (code === 92) {
                end += 2
                continue
            }
            if (code === 34) {
                break
            }
            end += 1
        }
        if (end >= text.length) {
            break
        }

        const literal = text.slice(start + 1, end)
        // a preceding backslash means this quote sits inside another literal
        if (text.charCodeAt(start - 1) !== 92 && literal.includes('media_url_https')) {
            try {
                medias.push(...extractMediasFromResponseText(parseScriptStringLiteral(literal)))
            } catch (e) {
                console.warn('[MediaGrab] could not read embedded response', e)
            }
        }

        start = text.indexOf(opening, end + 1)
    }

    return medias
}

// Decodes the body of a double-quoted JS string literal. JSON.parse understands
// every escape the serializer emits except \xNN (it writes "<" as \x3C).
function parseScriptStringLiteral(literal) {
    const jsonSafe = literal.includes('\\x')
        ? literal.replace(/\\(x([0-9A-Fa-f]{2})|[\s\S])/g, (match, _escape, hex) => hex ? '\\u00' + hex : match)
        : literal
    return JSON.parse('"' + jsonSafe + '"')
}

function storeMedias(medias) {
    if (!medias.length) {
        return
    }
    const existing = JSON.parse(sessionStorage.getItem('MediaGrab') || '[]')
    sessionStorage.setItem('MediaGrab', JSON.stringify(deduplicateMedia(existing, medias)))
}

function fileExtension(url) {
    const splited = url.split('.')
    return splited[splited.length - 1].split('?')[0]
}

function downloadMp4Video({ url, readableFilename }) {
    browser.storage.sync.get({
        spcificPathName: false,
        readableName: false
    }).then((items) => {
        let options = {
            url: url,
            saveAs: items.spcificPathName
        }

        if (items.readableName) {
            options.filename = readableFilename + '.' + fileExtension(url)
        }

        browser.downloads.download(options)
    })
}

function downloadImage({ url, readableFilename }) {
    browser.storage.sync.get({
        spcificPathName: false,
        readableName: false
    }).then((items) => {
        const uploadedImageQuery = /https:\/\/pbs.twimg.com\/media\/(.*)?\?.*/g
        const fileNameRegex = /([^/\\&\?]+)(\.\w{2,4})(?=([\?&].*$|$))/

        const nameMatches = uploadedImageQuery.exec(url)
        const filenameMatches = fileNameRegex.exec(url)

        let options = {
            url: url,
            saveAs: items.spcificPathName
        }

        let filename = 'no_title'
        const format = filenameMatches[2] || ".jpg"

        if (nameMatches.length) {
            filename = nameMatches[1]
        }

        if (!!items.readableName) {
            if (!!chrome.downloads.onDeterminingFilename) {
                readableNameList[`${filename}`] = `${readableFilename}${format} `

                if (!!chrome.downloads.onDeterminingFilename && !isRenamerActivated()) {
                    chrome.downloads.onDeterminingFilename.addListener(chromeDownloadRenamer)
                }
            }
            filename = readableFilename
        }

        if (filenameMatches.length) {
            // `filename` from the media-url match already carries the extension
            // (e.g. "HLHEfGGWIAAmkec.jpg"), so blindly appending `format` produced
            // a doubled ".jpg.jpg". Strip a matching trailing extension first.
            const base = filename.endsWith(format)
                ? filename.slice(0, -format.length)
                : filename
            options.filename = `${base}${format}`
        }

        browser.downloads.download(options)
            .then((_downloadItem) => {
                if (!!chrome.downloads.onDeterminingFilename) {
                    if (!Object.keys(readableNameList).length) {
                        chrome.downloads.onDeterminingFilename.removeListener(chromeDownloadRenamer)
                    }
                }
            })
    })
}

function isRenamerActivated() {
    return chrome.downloads.onDeterminingFilename.hasListener(chromeDownloadRenamer)
}
