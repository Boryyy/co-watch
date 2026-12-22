// A clock for the page. Browsers slow the page's own timers down while its tab is in the background, but not a worker's.
setInterval(() => postMessage(0), 20);
