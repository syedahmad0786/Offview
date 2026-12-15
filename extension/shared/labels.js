// Step labels: a pure core that works on plain descriptor objects (unit-tested in node) and a thin DOM
// extractor used by the content script. Text comes only from interactive elements (or a short own text);
// anything else is labelled by where it happened ("Clicked in Inbox"). Field values are never read.
// Classic script: exposes globalThis.ABX.labels.
(function (root) {
  'use strict';

  const MAX = 40;
  const INTERACTIVE = [
    'button', 'a[href]', 'input', 'select', 'textarea', 'label', 'summary',
    '[role=button]', '[role=link]', '[role=menuitem]', '[role=menuitemcheckbox]', '[role=menuitemradio]',
    '[role=tab]', '[role=option]', '[role=checkbox]', '[role=radio]', '[role=switch]',
  ].join(',');
  const EDITABLE = '[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]';
  const LANDMARK = [
    'main', 'nav', 'aside', 'header', 'footer', 'dialog', 'form[aria-label]', 'form[aria-labelledby]',
    'section[aria-label]', 'section[aria-labelledby]',
    '[role=main]', '[role=navigation]', '[role=complementary]', '[role=banner]', '[role=contentinfo]',
    '[role=region]', '[role=dialog]', '[role=alertdialog]', '[role=search]', '[role=form]',
  ].join(',');
  const ROLE_NAMES = {
    main: 'main content', navigation: 'navigation', complementary: 'sidebar', banner: 'header', contentinfo: 'footer',
    dialog: 'dialog', alertdialog: 'dialog', search: 'search', form: 'form', region: 'section',
  };
  const TAG_ROLES = { main: 'main', nav: 'navigation', aside: 'complementary', header: 'banner', footer: 'contentinfo', dialog: 'dialog', form: 'form', section: 'region' };
  const HEADING = 'h1,h2,h3,h4,h5,h6,[role=heading]';
  const FIELD_INPUTS = /^(text|search|email|tel|url|password|number|date|datetime-local|month|week|time|color|range|file|)$/;
  const BUTTON_INPUTS = /^(submit|button|reset|image)$/;
  const KEYS = { Enter: 'Enter', Escape: 'Escape', Tab: 'Tab' };

  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  function cap(s, max = MAX) {
    const t = clean(s);
    return t.length > max ? t.slice(0, max - 1).trimEnd() + '\u2026' : t;
  }
  const humanize = (s) => clean(String(s || '').replace(/[_\-[\].]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')).toLowerCase();
  const firstLine = (s) => String(s == null ? '' : s).split(/\n/).map(clean).find(Boolean) || '';

  function isField(el) {
    if (!el) return false;
    if (el.editable) return true;
    if (el.tag === 'textarea' || el.tag === 'select') return true;
    if (el.tag === 'input') return FIELD_INPUTS.test(el.type || '');
    return false;
  }
  function toggleRole(el) {
    if (!el) return '';
    if (el.tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) return el.type;
    if (el.role === 'checkbox' || el.role === 'radio' || el.role === 'switch' || el.role === 'menuitemcheckbox' || el.role === 'menuitemradio') return el.role;
    return '';
  }

  // Visible text of an interactive element: short text is used as is; a long single-line text is capped;
  // a long multi-line text is a container (menus, cards, switchers) and is not used.
  function usableText(text) {
    const raw = String(text == null ? '' : text);
    const t = clean(raw);
    if (!t) return '';
    if (t.length <= MAX) return t;
    const lines = raw.split(/\n/).map(clean).filter(Boolean);
    if (lines.length > 1 || t.length > MAX * 2) return '';
    return cap(t);
  }

  // A name attribute is a last resort: "q" or "s" is a search box, other cryptic names fall back to the type.
  const TYPE_NAMES = { search: 'Search', email: 'Email', tel: 'Phone', url: 'URL', password: 'Password', number: 'Number', date: 'Date' };
  function fieldNameAttr(el) {
    const raw = String(el.nameAttr || '');
    if (/^(q|s|query|search|keywords?|search[_-]?query)$/i.test(raw) || el.type === 'search') return 'Search';
    const h = humanize(raw);
    if (h.replace(/[^a-z]/gi, '').length >= 3) return h;
    return TYPE_NAMES[el.type] || '';
  }

  function nameOf(el) {
    if (!el) return '';
    const pick = (...xs) => { for (const x of xs) { const c = cap(x); if (c) return c; } return ''; };
    const aria = pick(el.ariaLabel, el.labelledBy);
    if (aria) return aria;
    if (isField(el)) return pick(firstLine(el.label), el.placeholder, el.title, fieldNameAttr(el));
    if (el.tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) return pick(firstLine(el.label), el.title, humanize(el.nameAttr));
    if (el.tag === 'input' && BUTTON_INPUTS.test(el.type || '')) return pick(el.buttonText, el.alt, el.title, el.type === 'submit' ? 'Submit' : '');
    if (el.tag === 'label') return pick(firstLine(el.text));
    return usableText(el.text) || pick(el.title, el.alt);
  }

  function contextOf(ctx) {
    const c = ctx || {};
    return cap(firstLine(c.heading)) || cap(c.label) || ROLE_NAMES[c.role] || 'the page';
  }

  // desc: { kind: 'click'|'type'|'key'|'select'|'toggle', el?, own?, context?, key?, checked? }
  //   el: the interactive element { tag, role, type, editable, ariaLabel, labelledBy, label, placeholder,
  //       title, alt, text, buttonText, nameAttr, ariaChecked }
  //   own: the clicked element when it is not inside an interactive one { tag, text }
  //   context: { heading, label, role } of the closest landmark or dialog
  // opts.redact(text) -> text (strict privacy) is applied to target and context.
  // Returns { kind, verb, target, context, label } or null when the event is not worth a step.
  function labelFromDescriptor(desc, opts) {
    const d = desc || {};
    const redact = (opts && opts.redact) || ((x) => x);
    const el = d.el || null;
    let context = contextOf(d.context);
    let kind = d.kind || 'click';
    let verb = 'Clicked';
    let target = '';
    const field = isField(el);
    const name = nameOf(el);

    if (kind === 'key') {
      const k = KEYS[d.key];
      if (!k) return null;
      verb = 'Pressed';
      target = k;
      if (field && name) context = name;
      const label = redact(field && name ? 'Pressed ' + k + ' in ' + name : 'Pressed ' + k);
      return { kind, verb, target, context: redact(context), label };
    }
    if (kind === 'type') {
      verb = 'Typed in';
      target = name || 'a field';
    } else if (kind === 'select') {
      verb = 'Changed';
      target = name || 'a list';
    } else if (kind === 'toggle' || (kind === 'click' && toggleRole(el) && el.tag !== 'input')) {
      const tr = toggleRole(el);
      // native inputs report the new state from 'change'; ARIA widgets report the state before the click
      const on = kind === 'toggle' ? !!d.checked : !(el && String(el.ariaChecked) === 'true');
      kind = 'click';
      if (tr === 'radio' || tr === 'menuitemradio') verb = 'Selected';
      else if (tr === 'switch') verb = on ? 'Turned on' : 'Turned off';
      else verb = on ? 'Checked' : 'Unchecked';
      target = name || 'an option';
    } else if (field) {
      verb = 'Clicked into';
      target = name || 'a field';
    } else if (name) {
      target = name;
    } else {
      const own = d.own ? clean(d.own.text) : '';
      if (own && own.length < MAX) target = own;
    }
    if (!target) {
      verb = 'Clicked in';
      target = context;
    }
    target = redact(target);
    context = redact(context);
    return { kind, verb, target, context, label: verb + ' ' + target };
  }

  // ---------- DOM extractor (content script) ----------
  function textOfIds(doc, ids) {
    if (!ids) return '';
    return String(ids).split(/\s+/).map((id) => { const n = doc.getElementById(id); return n ? n.textContent : ''; }).join(' ');
  }
  function ownText(node) {
    let s = '';
    for (const c of node.childNodes) if (c.nodeType === 3) s += c.nodeValue;
    return s;
  }
  function innerTextOf(el) {
    const t = el.innerText;
    return typeof t === 'string' ? t.slice(0, 400) : String(el.textContent || '').slice(0, 400);
  }
  function fieldLabel(el) {
    const doc = el.ownerDocument;
    const labels = el.labels && el.labels.length ? [...el.labels] : [];
    if (!labels.length && el.id && doc) {
      try { const l = doc.querySelector('label[for="' + (root.CSS && CSS.escape ? CSS.escape(el.id) : el.id) + '"]'); if (l) labels.push(l); } catch (e) { /* ignore */ }
    }
    if (!labels.length) { const w = el.closest && el.closest('label'); if (w) labels.push(w); }
    for (const l of labels) {
      const t = clean(ownText(l)) || clean(l.contains(el) ? '' : l.textContent);
      if (t) return t.replace(/[:*]\s*$/, '');
    }
    return '';
  }
  function elementInfo(el) {
    const doc = el.ownerDocument;
    const tag = el.tagName.toLowerCase();
    const editable = !!el.isContentEditable && !/^(input|textarea|select)$/.test(tag);
    const type = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : '';
    const info = {
      tag, type, editable,
      role: String(el.getAttribute('role') || '').toLowerCase(),
      ariaLabel: el.getAttribute('aria-label') || '',
      labelledBy: textOfIds(doc, el.getAttribute('aria-labelledby')),
      title: el.getAttribute('title') || '',
      ariaChecked: el.getAttribute('aria-checked') || '',
      nameAttr: el.getAttribute('name') || '',
      placeholder: el.getAttribute('placeholder') || el.getAttribute('aria-placeholder') || '',
      alt: '', label: '', text: '', buttonText: '',
    };
    const img = tag === 'img' ? el : el.querySelector && el.querySelector('img[alt]');
    if (img) info.alt = img.getAttribute('alt') || '';
    if (editable || tag === 'textarea' || tag === 'select' || (tag === 'input' && !BUTTON_INPUTS.test(type))) {
      info.label = tag === 'input' || tag === 'textarea' || tag === 'select' ? fieldLabel(el) : '';
    } else if (tag === 'input') {
      info.buttonText = el.getAttribute('value') || '';
    } else {
      info.text = innerTextOf(el);
    }
    return info;
  }
  function contextInfo(node) {
    const lm = node.closest && node.closest(LANDMARK);
    if (!lm) return {};
    const tag = lm.tagName.toLowerCase();
    const h = lm.querySelector(HEADING);
    return {
      heading: h ? innerTextOf(h) : '',
      label: lm.getAttribute('aria-label') || textOfIds(lm.ownerDocument, lm.getAttribute('aria-labelledby')),
      role: String(lm.getAttribute('role') || TAG_ROLES[tag] || '').toLowerCase(),
    };
  }
  // target: event target; kind: 'click' | 'type' | 'key' | 'select' | 'toggle'.
  function describe(target, kind, extra) {
    let t = target;
    if (t && t.nodeType !== 1) t = t.parentElement;
    if (!t || !t.closest) return Object.assign({ kind, el: null, own: null, context: {} }, extra);
    let el = t.closest(INTERACTIVE);
    if (kind === 'click' && el?.matches('a[href]')) {
      const label = el.querySelector(HEADING) || el;
      const visible = label.checkVisibility?.({ opacityProperty: true, visibilityProperty: true });
      const text = visible && !label.isContentEditable && !label.querySelector('input,textarea,select,[contenteditable]') ? label.innerText?.slice(0, 400) : '';
      return { kind, el: { tag: 'a', text: usableText(text) || 'a link' } };
    }
    if (!el) { const ed = t.closest(EDITABLE); if (ed) { el = ed; while (el.parentElement && el.parentElement.isContentEditable) el = el.parentElement; } }
    const desc = { kind, el: el ? elementInfo(el) : null, own: null, context: contextInfo(el || t) };
    if (!el) { const txt = innerTextOf(t); desc.own = { tag: t.tagName.toLowerCase(), text: clean(txt).length < MAX ? txt : '' }; }
    return Object.assign(desc, extra);
  }
  function stepFor(target, kind, extra, opts) {
    return labelFromDescriptor(describe(target, kind, extra), opts);
  }

  const api = { MAX, INTERACTIVE, LANDMARK, cap, labelFromDescriptor, nameOf, contextOf, isField, describe, stepFor };
  root.ABX = root.ABX || {};
  root.ABX.labels = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
