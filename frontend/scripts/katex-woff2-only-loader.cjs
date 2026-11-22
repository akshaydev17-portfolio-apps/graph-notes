// A webpack loader that keeps only the woff2 file in each @font-face of KaTeX's stylesheet.
//
// katex.min.css lists every font three times (woff2, woff, ttf), and the bundler emits every file a url()
// names, so all three would land in out/ and the service worker would precache them all. Every browser that
// runs this app (Safari 16.4+, current Chrome and Firefox) takes woff2, which is also the smallest, so the
// woff and ttf fallbacks are dropped: about two thirds of the font bytes. Run before the CSS loaders (see
// next.config.mjs), on the stylesheet as KaTeX ships it, so a KaTeX upgrade needs no change here.
module.exports = function katexWoff2Only(source) {
  return source.replace(/,url\([^)]*\.woff\) format\("woff"\),url\([^)]*\.ttf\) format\("truetype"\)/g, '');
};
