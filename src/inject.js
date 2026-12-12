//anonymous function injected directly into the page, to allow proper interceptions
(function () {

    //get original twitter fetch and XHR methods
    const originalFetch = window.fetch;
    const originalXHROpen = XMLHttpRequest.prototype.open;
    const originalXHRSend = XMLHttpRequest.prototype.send;

    //overriding fetch and XML requests
    window.fetch = async function (...args) {
        const response = await originalFetch.apply(this, args);
        try {
            //only clone what we read: an unread clone keeps the whole body (e.g. video
            //segments) buffered in memory
            if (isGraphqlUrl(requestUrl(args[0]))) {
                interceptResponse(response.clone());
            }
        } catch (e) {
            console.warn('[inject.js] fetch intercept error', e);
        }
        return response;
    };

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this._url = url;
        return originalXHROpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (...args) {
        this.addEventListener('load', function () {
            if (this.responseType !== '' && this.responseType !== 'text') return;
            if (!isGraphqlUrl(requestUrl(this._url))) return;
            interceptRawResponse(this.responseText);
        });
        return originalXHRSend.apply(this, args);
    };

    //fetch accepts a string, a URL or a Request
    function requestUrl(input) {
        if (typeof input === 'string') return input;
        return String(input?.url || input?.href || input || '');
    }

    //classic UI: https://x.com/i/api/graphql/<id>/<Operation>
    //2026 rewrite: https://api.x.com/graphql/<id>/<Operation>
    function isGraphqlUrl(url) {
        return url.includes('/graphql/') || url.includes('/TweetDetail');
    }

    async function interceptResponse(response) {
        try {
            interceptRawResponse(await response.text());
        } catch (e) {
            console.warn('[inject.js] fetch parse error', e);
        }
    }

    function interceptRawResponse(text) {
        try {
            //extractMediasFromResponseText / storeMedias: twitter_video_downloader.js
            storeMedias(extractMediasFromResponseText(text));
        } catch (e) {
            console.warn('[inject.js] JSON parse error', e);
        }
    }

    //The content script asks whether React already owns an element before it adds the
    //download button next to it. In the 2026 rewrite posts arrive as server-rendered
    //HTML and are hydrated later; an extra node in there before that makes React throw
    //the server markup away and render the timeline again. React tags every element it
    //owns with a "__react…" property, but the content script's isolated world cannot
    //see page-side properties, so it sends this event and reads the answer from
    //preventDefault(). Sent to the document itself it only asks "is anyone listening?".
    document.addEventListener('mediagrab:probe', (event) => {
        const target = event.target;
        if (target === document || Object.keys(target).some(key => key.startsWith('__react'))) {
            event.preventDefault();
        }
    }, true);
})();
