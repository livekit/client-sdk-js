// tiny, simplified version of https://github.com/lancedikson/bowser/blob/master/src/parser-browsers.js
// reduced to only differentiate Chrome(ium) based browsers / Firefox / Safari

const commonVersionIdentifier = /version\/(\d+(\.?_?\d+)+)/i;

export type DetectableBrowser = 'Chrome' | 'Firefox' | 'Safari';
export type DetectableOS = 'iOS' | 'macOS';

export type BrowserDetails = {
  name: DetectableBrowser;
  version: string;
  os?: DetectableOS;
  osVersion?: string;
};

let browserDetails: BrowserDetails | undefined;

export function getBrowser(userAgent?: string, force = true): BrowserDetails | undefined {
  if (typeof userAgent === 'undefined' && typeof navigator === 'undefined') {
    return;
  }
  const ua = (userAgent ?? navigator.userAgent).toLowerCase();
  if (browserDetails === undefined || force) {
    // Only the browser this code runs in has client hints, a user agent string passed in has none.
    const chromiumVersion = userAgent === undefined ? getChromiumBrandVersion() : undefined;
    if (chromiumVersion !== undefined) {
      const details = chromeBrowser.describe(ua);
      browserDetails = { ...details, version: details.version || chromiumVersion };
    } else {
      const browser = browsersList.find(({ test }) => test.test(ua));
      browserDetails = browser?.describe(ua);
    }
  }
  return browserDetails;
}

/**
 * The major version of the `Chromium` brand in `navigator.userAgentData`, if the browser has one.
 * Chromium based browsers report their engine there, also when their user agent has no `Chrome/`
 * token. The API exists only in Chromium and only in secure contexts, so `undefined` does not
 * prove another engine.
 */
function getChromiumBrandVersion(): string | undefined {
  const brands = (navigator as Navigator & { userAgentData?: { brands?: unknown } }).userAgentData
    ?.brands;
  if (!Array.isArray(brands)) {
    return undefined;
  }
  const chromium = brands.find((entry) => entry?.brand === 'Chromium');
  return typeof chromium?.version === 'string' ? chromium.version : undefined;
}

const chromeBrowser = {
  test: /chrom|crios|crmo/i,
  describe(ua: string) {
    const browser: BrowserDetails = {
      name: 'Chrome',
      version: getMatch(/(?:chrome|chromium|crios|crmo)\/(\d+(\.?_?\d+)+)/i, ua),
      os: ua.toLowerCase().includes('crios') ? 'iOS' : undefined,
      osVersion: getOSVersion(ua),
    };

    return browser;
  },
};

const browsersList = [
  {
    test: /firefox|iceweasel|fxios/i,
    describe(ua: string) {
      const browser: BrowserDetails = {
        name: 'Firefox',
        version: getMatch(/(?:firefox|iceweasel|fxios)[\s/](\d+(\.?_?\d+)+)/i, ua),
        os: ua.toLowerCase().includes('fxios') ? 'iOS' : undefined,
        osVersion: getOSVersion(ua),
      };
      return browser;
    },
  },
  chromeBrowser,
  /* Safari */
  {
    test: /safari|applewebkit/i,
    describe(ua: string) {
      const browser: BrowserDetails = {
        name: 'Safari',
        version: getMatch(commonVersionIdentifier, ua),
        os: ua.includes('mobile/') ? 'iOS' : 'macOS',
        osVersion: getOSVersion(ua),
      };

      return browser;
    },
  },
];

function getMatch(exp: RegExp, ua: string, id = 1) {
  const match = ua.match(exp);
  return (match && match.length >= id && match[id]) || '';
}

function getOSVersion(ua: string) {
  return ua.includes('mac os')
    ? getMatch(/\(.+?(\d+_\d+(:?_\d+)?)/, ua, 1).replace(/_/g, '.')
    : undefined;
}
