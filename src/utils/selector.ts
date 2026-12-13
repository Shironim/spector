const PSEUDO_CLASS_NAMES =
  'active|any-link|autofill|checked|default|disabled|empty|enabled|first-child|first-of-type|focus|focus-visible|focus-within|fullscreen|has|hover|indeterminate|invalid|is|last-child|last-of-type|link|local-link|modal|not|nth-child|nth-last-child|nth-last-of-type|nth-of-type|only-child|only-of-type|optional|paused|picture-in-picture|placeholder-shown|playing|read-only|read-write|required|root|scope|target|user-invalid|user-valid|valid|visited|where';

const PSEUDO_CHAIN_RE = new RegExp(`^(?:::(?:[a-zA-Z][a-zA-Z0-9-]*)|:(?:${PSEUDO_CLASS_NAMES}))+(?:\\(|$)`);

const PLAYWRIGHT_ENGINE_PREFIX_RE = /^(?:text|role|xpath|css|id|data-testid|data-test|data-cy)\s*=/i;

const BRACKET_TOKEN = String.raw`\[(?:[^\]"'\\]|\\.|"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*')*\]`;
const SELECTOR_TOKEN = new RegExp(
  String.raw`\\.|\.([a-zA-Z0-9_\-:/%]+(?:\.\d+)?)(?:(${BRACKET_TOKEN})([a-zA-Z0-9_\-:/%]*))?|${BRACKET_TOKEN}`,
  'g',
);

export function isPlaywrightSelectorEngine(selector: string): boolean {
  const trimmed = selector.trim();
  return PLAYWRIGHT_ENGINE_PREFIX_RE.test(trimmed) || trimmed.includes('>>');
}

/**
 * Escapes Tailwind CSS utility class characters (brackets, colons, slashes, dots, percents)
 * while preserving real CSS pseudo-classes such as :nth-of-type(2) or :hover,
 * and leaving Playwright selector engines (text=, role=, xpath=, etc.) untouched.
 */
export function escapeTailwindSelector(selector: string): string {
  if (!selector || isPlaywrightSelectorEngine(selector)) return selector;
  return selector.replace(
    SELECTOR_TOKEN,
    (match, head: string | undefined, bracket = '', suffix = '') => {
      if (!head) return match;
      const attribute = bracket.slice(1, -1);
      const cssAttribute = bracket && /^\s*[-\w]+\s*(?:$|[~|^$*]?=)/.test(attribute);
      // Bare bracket values after a utility prefix are Tailwind shorthand.
      if (cssAttribute && (!head.endsWith('-') || attribute.includes('='))) {
        return escapeTailwindSelector('.' + head) + bracket + suffix;
      }
      const className = head + bracket + suffix;
      const escapedClass = className.replace(/(?<!\\)([:/\[\]#%.])/g, (char: string, _token: string, offset: number) => {
        if (
          char === ':' &&
          (
            className[offset + 1] === ':' ||
            (offset > 0 && className[offset - 1] === ':') ||
            PSEUDO_CHAIN_RE.test(className.slice(offset))
          )
        ) {
          return char;
        }
        return `\\${char}`;
      });
      return '.' + escapedClass;
    }
  );
}

export const IN_BROWSER_CSS_SELECTOR_FN = `
function getCssSelector(el) {
  if (!el || el.nodeType !== 1) return '';
  if (el === document.documentElement) return 'html';
  if (el === document.body) return 'body';

  const isUnique = (sel) => {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  };

  if (el.id) {
    const idSel = '#' + CSS.escape(el.id);
    if (isUnique(idSel)) return idSel;
  }

  for (const attr of ['data-testid', 'data-test', 'data-cy']) {
    const val = el.getAttribute(attr);
    if (val) {
      const attrSel = '[' + attr + '="' + CSS.escape(val) + '"]';
      if (isUnique(attrSel)) return attrSel;
    }
  }

  const path = [];
  let curr = el;
  while (curr && curr.nodeType === 1 && curr !== document.body && curr !== document.documentElement) {
    const tag = curr.tagName.toLowerCase();

    if (curr.id) {
      const idSel = '#' + CSS.escape(curr.id);
      if (isUnique(idSel)) {
        path.unshift(idSel);
        break;
      }
    }

    let matchedUniqueAttr = false;
    for (const attr of ['data-testid', 'data-test', 'data-cy']) {
      const val = curr.getAttribute(attr);
      if (val) {
        const attrSel = '[' + attr + '="' + CSS.escape(val) + '"]';
        if (isUnique(attrSel)) {
          path.unshift(attrSel);
          matchedUniqueAttr = true;
          break;
        }
      }
    }
    if (matchedUniqueAttr) break;

    const parent = curr.parentElement;
    if (!parent) {
      path.unshift(tag);
      break;
    }

    let classHint = '';
    if (curr.className && typeof curr.className === 'string') {
      const classes = curr.className
        .trim()
        .split(/\\s+/)
        .filter((c) => c && !c.includes(':') && !['flex', 'grid', 'hidden', 'block', 'inline', 'relative', 'absolute'].includes(c));
      if (classes.length > 0) {
        classHint = '.' + CSS.escape(classes[0]);
      }
    }

    const siblings = Array.from(parent.children).filter((c) => c.tagName.toLowerCase() === tag);
    if (siblings.length > 1) {
      const index = siblings.indexOf(curr) + 1;
      path.unshift(tag + classHint + ':nth-of-type(' + index + ')');
    } else {
      path.unshift(tag + classHint);
    }
    curr = parent;
  }

  return path.length > 0 ? path.join(' > ') : el.tagName.toLowerCase();
}
`;

export const IN_BROWSER_SANITIZE_PATH_FN = `
function sanitizeUrlPath(rawUrl) {
  if (!rawUrl) return '';
  if (rawUrl.startsWith('data:')) return '[data-uri]';
  if (rawUrl.startsWith('blob:')) return '[blob-uri]';
  try {
    return new URL(rawUrl, window.location.href).pathname || rawUrl;
  } catch {
    return rawUrl.split('?')[0].split('#')[0];
  }
}
`;

export const IN_BROWSER_SOURCE_FILE_FN = `
function sanitizeSourceFile(rawFile, lineNumber) {
  if (!rawFile || typeof rawFile !== 'string') return undefined;
  const normalized = rawFile.replace(/\\\\/g, '/').replace(/^file:\\/\\//, '');
  const withLeadingSlash = normalized.startsWith('/') ? normalized : '/' + normalized;
  const markers = ['/app/', '/src/', '/pages/', '/components/', '/layouts/', '/views/', '/features/', '/modules/', '/widgets/'];
  let shortPath = normalized;
  for (const marker of markers) {
    const idx = withLeadingSlash.lastIndexOf(marker);
    if (idx !== -1) {
      shortPath = withLeadingSlash.slice(idx + 1);
      break;
    }
  }
  if (shortPath === normalized && normalized.startsWith('/')) {
    const parts = normalized.split('/').filter(Boolean);
    shortPath = parts.slice(-4).join('/');
  }
  if (typeof lineNumber === 'number' && Number.isFinite(lineNumber) && lineNumber > 0) {
    return shortPath + ':' + Math.round(lineNumber);
  }
  return shortPath || undefined;
}

function getSourceFile(el) {
  if (!el || el.nodeType !== 1) return undefined;
  let curr = el;
  let fallbackFile;
  for (let depth = 0; curr && depth < 12; depth++) {
    // Vue 3 / Nuxt dev metadata
    const vueComp = curr.__vueParentComponent;
    if (vueComp) {
      let vc = vueComp;
      for (let vDepth = 0; vc && vDepth < 8; vDepth++) {
        const raw = vc.type && vc.type.__file;
        if (typeof raw === 'string' && raw) {
          if (!raw.includes('node_modules')) {
            return sanitizeSourceFile(raw);
          }
          if (!fallbackFile) fallbackFile = sanitizeSourceFile(raw);
        }
        vc = vc.parent;
      }
    }

    // React Fiber dev metadata (React 17/18 _debugSource + React 19 _debugStack)
    const keys = Object.keys(curr);
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
        let fiber = curr[key];
        for (let fDepth = 0; fiber && fDepth < 12; fDepth++) {
          const src = fiber._debugSource || (fiber._debugOwner && fiber._debugOwner._debugSource);
          if (src && typeof src.fileName === 'string' && src.fileName) {
            if (!src.fileName.includes('node_modules')) {
              return sanitizeSourceFile(src.fileName, src.lineNumber);
            }
            if (!fallbackFile) fallbackFile = sanitizeSourceFile(src.fileName, src.lineNumber);
          }
          // React 19 removed _debugSource in favor of _debugStack (Error with JSX callsite stack)
          const stack = (fiber._debugStack && typeof fiber._debugStack.stack === 'string' && fiber._debugStack.stack) ||
            (fiber._debugOwner && fiber._debugOwner._debugStack && typeof fiber._debugOwner._debugStack.stack === 'string' && fiber._debugOwner._debugStack.stack);
          if (stack) {
            const lines = stack.split('\\n');
            for (let li = 0; li < lines.length; li++) {
              const m = lines[li].match(/(?:https?:\\/\\/[^\\/\\s)]+\\/|file:\\/\\/|\\()([^\\s():]+\\.(?:[jt]sx?|mjs|cjs)):(\\d+)/);
              if (m && m[1] && !m[1].includes('node_modules') && !m[1].includes('react-dom')) {
                return sanitizeSourceFile(m[1], Number(m[2]));
              }
            }
          }
          fiber = fiber.return;
        }
        break;
      }
    }

    curr = curr.parentElement;
  }
  return fallbackFile;
}
`;

export const IN_BROWSER_STYLE_AND_VISIBILITY_FN = `
const styleCache = new WeakMap();
const getStyle = (el) => {
  let cs = styleCache.get(el);
  if (!cs) {
    cs = window.getComputedStyle(el);
    styleCache.set(el, cs);
  }
  return cs;
};

const hiddenCache = new WeakMap();
const isHiddenOrInHiddenAncestor = (el) => {
  const cached = hiddenCache.get(el);
  if (cached !== undefined) return cached;
  const cs = getStyle(el);
  if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.contentVisibility === 'hidden') {
    hiddenCache.set(el, true);
    return true;
  }
  const parent = el.parentElement;
  const hidden = parent && parent !== document.documentElement
    ? isHiddenOrInHiddenAncestor(parent)
    : false;
  hiddenCache.set(el, hidden);
  return hidden;
};
`;

export const IN_BROWSER_DOM_SAMPLER_FN = `
const buildSkippedRows = (elements, maxElements) => {
  const skippedRows = new Set();
  if (elements.length <= maxElements) return skippedRows;
  const rowGroups = new Map();
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    const role = el.getAttribute ? el.getAttribute('role') : '';
    const parent = el.parentElement;
    if (!parent) continue;
    const pTag = parent.tagName ? parent.tagName.toLowerCase() : '';
    const pRole = parent.getAttribute ? parent.getAttribute('role') : '';
    if ((tag === 'tr' && pTag === 'tbody') || (role === 'row' && pRole === 'rowgroup')) {
      let rows = rowGroups.get(parent);
      if (!rows) { rows = []; rowGroups.set(parent, rows); }
      rows.push(el);
    }
  }
  rowGroups.forEach((rows) => {
    if (rows.length > 4) {
      for (let r = 3; r < rows.length - 1; r++) {
        skippedRows.add(rows[r]);
      }
    }
  });
  return skippedRows;
};

const isInSkippedRow = (el, skippedRows) => {
  if (skippedRows.size === 0) return false;
  let curr = el;
  while (curr && curr !== document.body && curr !== document.documentElement) {
    if (skippedRows.has(curr)) return true;
    curr = curr.parentElement;
  }
  return false;
};

const prioritizeOpenDialogs = (elements, maxElements, hasRootSelector) => {
  if (hasRootSelector || elements.length <= maxElements) return elements;
  const dialogRoots = new Set();
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (typeof el.getAttribute !== 'function') continue;
    const role = el.getAttribute('role');
    const ariaModal = el.getAttribute('aria-modal');
    if ((role === 'dialog' || ariaModal === 'true') && !isHiddenOrInHiddenAncestor(el)) {
      dialogRoots.add(el);
    }
  }
  if (dialogRoots.size === 0) return elements;
  const dialogEls = [];
  const restEls = [];
  const inDialogCache = new WeakMap();
  const isInOpenDialog = (el) => {
    const cached = inDialogCache.get(el);
    if (cached !== undefined) return cached;
    if (dialogRoots.has(el)) {
      inDialogCache.set(el, true);
      return true;
    }
    const parent = el.parentElement;
    const inside = parent && parent !== document.body && parent !== document.documentElement
      ? isInOpenDialog(parent)
      : false;
    inDialogCache.set(el, inside);
    return inside;
  };
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (isInOpenDialog(el)) dialogEls.push(el);
    else restEls.push(el);
  }
  return dialogEls.length > 0 ? [...dialogEls, ...restEls] : elements;
};
`;

export function normalizeSelectorPattern(selector: string): string {
  if (!selector) return selector;
  return selector
    .replace(/:nth-of-type\(\d+\)/g, ':nth-of-type(*)')
    .replace(/:nth-child\(\d+\)/g, ':nth-child(*)');
}
